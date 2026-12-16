import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  arrive,
  getSession,
  hasSession,
  onChangedElsewhere,
  onNoAccess,
  onSignedOut,
  signOut,
} from "./api/client";
import type { Arrival, SessionAnswer } from "./api/client";
import type { Session } from "./api/types";
import { ResourceProvider } from "./api/resource";
import { useStamp } from "./api/stamp";
import { SignedInProvider } from "./api/signed-in";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useDocumentTitle } from "./lib/hooks";
import { usePath } from "./lib/router";
import { routeFor } from "./routes";
import { Checking } from "./screens/Checking";
import { NoAccess } from "./screens/NoAccess";
import { NotFound } from "./screens/NotFound";
import { Setup, isSetupPath, type SetupAccount } from "./screens/setup/Setup";
import { SignIn } from "./screens/SignIn";
import { Unreachable } from "./screens/Unreachable";
import { AppShell } from "./shell/AppShell";
import { NewVersion } from "./shell/NewVersion";
import { useShell } from "./shell/useShell";

type View =
  | SessionAnswer
  | { kind: "checking" }
  // The browser is back from sign-in, and the server is being asked for the session.
  | { kind: "finishing"; answer: Promise<SessionAnswer> }
  | { kind: "unreachable"; reason: string };

// Without a stored token the sign-in screen is shown and the server is not asked.
const viewNow = (): View => (hasSession() ? { kind: "checking" } : { kind: "signed_out" });

function viewAfter(arrival: Arrival): View {
  if (arrival.kind === "sign_in") return { kind: "finishing", answer: arrival.answer };
  return viewNow();
}

const reasonFor = (cause: unknown) =>
  cause instanceof ApiError ? cause.message : "The request did not finish.";

/**
 * The signed-in app: the frame, and in it the page the address opens. Answers are kept for
 * as long as this is shown, so signing out drops them. Every page can tell who is signed in.
 */
function SignedIn({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  return (
    <ResourceProvider>
      <WithRoleNow session={session} onSignOut={onSignOut} />
    </ResourceProvider>
  );
}

/**
 * The person with their role as the frame's data says it now, read every half minute: an owner
 * made or unmade in the organization sees Settings change without signing in again.
 */
function WithRoleNow({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const said = useShell().data?.role;
  const role = said === "admin" || said === "member" ? said : session.role;
  const now = useMemo(() => (role === session.role ? session : { ...session, role }), [session, role]);
  return (
    <SignedInProvider value={now}>
      <Frame session={now} onSignOut={onSignOut} />
    </SignedInProvider>
  );
}

function Frame({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const path = usePath();
  const shell = useShell();
  // What changes elsewhere shows here within a few seconds: see api/stamp.ts.
  useStamp();
  const found = routeFor(path);
  useDocumentTitle(`${found === null ? "Not found" : found.route.title(found.params)} · Autopilot`);

  // An address whose screen is not built is an address of nothing.
  const page = found === null ? <NotFound /> : <found.route.screen.Page params={found.params} />;
  const Start = found?.route.screen.TopStart;
  const topStart = found !== null && Start ? <Start params={found.params} /> : undefined;

  return (
    <AppShell
      session={session}
      path={path}
      current={found?.route.under ?? null}
      shell={shell.data}
      topStart={topStart}
      onSignOut={onSignOut}
    >
      <NewVersion path={path} />
      <ErrorBoundary key={path}>{page}</ErrorBoundary>
    </AppShell>
  );
}

/** Who is signed in, as first-run setup shows it. */
function accountOf(view: View): SetupAccount {
  switch (view.kind) {
    case "checking":
    case "finishing":
      return { kind: "waiting" };
    case "signed_out":
      return { kind: "none", said: view.incomplete === true ? "Sign-in did not complete. Please try again." : null };
    case "unreachable":
      return { kind: "none", said: view.reason };
    case "no_access": {
      const { kind: _kind, ...refused } = view;
      return { kind: "refused", refused };
    }
    case "signed_in":
      return { kind: "in", session: view.session };
  }
}

/**
 * Decides which screen a person sees: sign-in, no access, or the app; or first-run setup, at
 * its own address, until the install is set up.
 * `arrival` is what sign-in left in the address bar, already taken out of it.
 */
export function App({ arrival }: { arrival: Arrival }) {
  const [view, setView] = useState<View>(() => viewAfter(arrival));
  const path = usePath();

  // A 401 on any call, and sign-out, end up here.
  useEffect(() => onSignedOut(() => setView({ kind: "signed_out" })), []);
  // And so does an account that is taken off the list while its tab is open.
  useEffect(() => onNoAccess((refused) => setView({ kind: "no_access", ...refused })), []);

  // Being signed in is the browser's, not the tab's. Another tab signing in or out changes
  // it here as well. A sign-in that this tab is finishing is left to finish.
  useEffect(
    () => onChangedElsewhere(() => setView((now) => (now.kind === "finishing" ? now : viewNow()))),
    [],
  );

  // Back and Forward can bring this page back as it was left, without loading it again.
  // Since then the person may have signed in, or out. So it looks again at what is kept.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setView(viewNow());
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  // The call for the session was made when the browser arrived. Here its answer is awaited.
  useEffect(() => {
    if (view.kind !== "finishing") return;
    let dropped = false;
    view.answer.then(
      (answer) => {
        if (!dropped) setView(answer);
      },
      (cause: unknown) => {
        if (!dropped) setView({ kind: "unreachable", reason: reasonFor(cause) });
      },
    );
    return () => {
      dropped = true;
    };
  }, [view]);

  // A fragment can also arrive without a page load, when the address changes in place.
  useEffect(() => {
    const onHashChange = () => {
      const next = arrive();
      if (next.kind !== "none") setView(viewAfter(next));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (view.kind !== "checking") return;
    const abort = new AbortController();
    getSession(abort.signal).then(
      (answer) => {
        if (!abort.signal.aborted) setView(answer);
      },
      (cause: unknown) => {
        if (!abort.signal.aborted) setView({ kind: "unreachable", reason: reasonFor(cause) });
      },
    );
    return () => abort.abort();
  }, [view]);

  const leave = useCallback(() => {
    void signOut();
  }, []);

  // Setup is shown signed in or not: signing in is one of its steps.
  if (isSetupPath(path)) return <Setup account={accountOf(view)} />;

  switch (view.kind) {
    case "checking":
    case "finishing":
      return <Checking />;
    case "signed_out":
      return <SignIn incomplete={view.incomplete === true} />;
    case "no_access":
      return <NoAccess refused={view} onSignOut={leave} />;
    case "unreachable":
      return <Unreachable reason={view.reason} onRetry={() => setView({ kind: "checking" })} />;
    case "signed_in":
      return <SignedIn session={view.session} onSignOut={leave} />;
  }
}
