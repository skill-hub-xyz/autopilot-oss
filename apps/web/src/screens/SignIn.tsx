import { useEffect, useState, useSyncExternalStore } from "react";
import {
  ApiError,
  SAMPLE_DATA,
  SIGN_IN_PROVIDER,
  beginSignIn,
  getSetupOpen,
  isLeavingToSignIn,
  onLeavingToSignIn,
} from "../api/client";
import { Button } from "../components/Button";
import { Credit } from "../components/Credit";
import { ProviderMark, SkillhubMark } from "../components/icons";
import { Notice } from "../components/Notice";
import { useDocumentTitle } from "../lib/hooks";
import { navigate } from "../lib/router";
import { SETUP_PATH } from "./setup/Setup";
import "./sign-in.css";

/**
 * Shown when nobody is signed in: SkillHub's mark over Autopilot's name, a line, and the
 * button, on the glow the other small screens have, with the credit to SkillHub at the foot.
 * The button sends the browser to the server, and the server does the rest. A new install
 * that is not set up yet sends the browser on to first-run setup.
 * `incomplete` says that the try this page came back from did not end in a session.
 */
export function SignIn({ incomplete = false }: { incomplete?: boolean }) {
  useDocumentTitle("Sign in · Autopilot");
  const [started, setStarted] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The button takes one press. It waits until the browser has left, or for ten seconds.
  const leaving = useSyncExternalStore(onLeavingToSignIn, isLeavingToSignIn);
  // A new install has nobody to sign in yet: it opens on first-run setup. Asked quietly; an
  // install that is set up, or a server that cannot say, leaves this screen as it is.
  useEffect(() => {
    const abort = new AbortController();
    getSetupOpen(abort.signal).then(
      (open) => {
        if (open === "open" && !abort.signal.aborted) navigate(`${SETUP_PATH}${window.location.search}`, { replace: true });
      },
      () => {},
    );
    return () => abort.abort();
  }, []);
  const said =
    problem ?? (incomplete && !started ? "Sign-in did not complete. Please try again." : null);

  const begin = () => {
    setStarted(true);
    setProblem(null);
    beginSignIn().catch((cause: unknown) => {
      setProblem(cause instanceof ApiError ? cause.message : "Sign-in could not be started.");
    });
  };

  return (
    <main className="sign-in glow">
      <div className="sign-in__body">
        <span className="sign-in__mark" aria-hidden="true">
          <SkillhubMark />
        </span>
        <div className="sign-in__words">
          <h1 className="sign-in__title">
            <span className="visually-hidden">Sign in to</span> Autopilot
          </h1>
          <p className="sign-in__lead">From a labelled Linear ticket to a pull request.</p>
        </div>
        {said !== null && <Notice>{said}</Notice>}
        <Button
          variant="tertiary"
          size="large"
          icon={<ProviderMark />}
          onClick={begin}
          disabled={leaving}
        >
          Sign in with {SIGN_IN_PROVIDER}
        </Button>
        {SAMPLE_DATA && (
          <p className="caption">Sample data. The button signs you in as a made-up person.</p>
        )}
      </div>
      <footer>
        <Credit />
      </footer>
    </main>
  );
}
