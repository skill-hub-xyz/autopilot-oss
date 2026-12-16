import { useCallback, useEffect, useId, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { setupAddressOf, setupCodeOf, type SetupOpen, type SetupProgress } from "@autopilot/core/screens";
import {
  ApiError,
  SAMPLE_DATA,
  SIGN_IN_PROVIDER,
  beginSignIn,
  browser,
  finishAppSetup,
  finishSetup,
  forgetSetupCode,
  getSetupOpen,
  getSetupProgress,
  isLeavingToSignIn,
  keepSetupCode,
  keptSetupCode,
  onActed,
  onLeavingToSignIn,
  startAppSetup,
  type Refused,
} from "../../api/client";
import { ResourceProvider, failureWords, useResource } from "../../api/resource";
import type { ConnectorKey, Session } from "../../api/types";
import { BrandMark } from "../../components/BrandMark";
import { Button, ButtonLink } from "../../components/Button";
import { ExternalLink } from "../../components/ExternalLink";
import { CheckIcon, ProviderMark } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { useDocumentTitle, useNow } from "../../lib/hooks";
import { navigate, routeTo, usePath } from "../../lib/router";
import { noAccessWords } from "../NoAccess";
import { CONNECTORS_CONFIG_KEY, getConnectorsConfig } from "../settings/api";
import { ConnectorForm } from "../settings/ConnectorForm";
import "../settings/settings.css";
import "./setup.css";

/**
 * First-run setup: what a new install shows at /setup until it is set up. The person gives the
 * setup code Autopilot printed in its log, then goes down one list, each step ticked as it is
 * done: the address, the GitHub App (GitHub makes it from Autopilot's manifest), signing in as the
 * first admin, Linear, Claude, Codex if they want it, and Finish. An install that is set up sends
 * the address on to Home. The server's side is apps/api/src/first-run.ts.
 */

export const SETUP_PATH = "/setup";
/** Where GitHub sends the browser back to once it has made the App. */
export const SETUP_GITHUB_PATH = "/setup/github";
export const isSetupPath = (path: string) => path === SETUP_PATH || path === SETUP_GITHUB_PATH;

/** Who is signed in in this browser, as the app knows it while setup is shown. */
export type SetupAccount =
  | { kind: "waiting" }
  /** `said`: why the last sign-in did not end in a session. */
  | { kind: "none"; said: string | null }
  | { kind: "in"; session: Session }
  | { kind: "refused"; refused: Refused };

/** With sample data, the case in the address goes along between setup's pages. */
function withSample(path: string): string {
  const scenario = SAMPLE_DATA ? new URLSearchParams(window.location.search).get("sample") : null;
  if (scenario === null) return path;
  return `${path}${path.includes("?") ? "&" : "?"}sample=${encodeURIComponent(scenario)}`;
}

/** GitHub's answers already traded, so a page drawn twice does not trade one twice: GitHub takes each once. */
const traded = new Set<string>();

export function Setup({ account }: { account: SetupAccount }) {
  useDocumentTitle("Set up · Autopilot");
  const [open, setOpen] = useState<SetupOpen | "failed" | null>(null);
  const [asks, setAsks] = useState(0);
  const [code, setCode] = useState<string | null>(() => keptSetupCode());
  const [first, setFirst] = useState<SetupProgress | null>(null);
  const [gateSaid, setGateSaid] = useState<string | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    setOpen(null);
    getSetupOpen(abort.signal).then(
      (said) => {
        if (!abort.signal.aborted) setOpen(said);
      },
      () => {
        if (!abort.signal.aborted) setOpen("failed");
      },
    );
    return () => abort.abort();
  }, [asks]);

  // Set up already: there is nothing to do here.
  useEffect(() => {
    if (open !== "closed") return;
    forgetSetupCode();
    navigate(withSample("/"), { replace: true });
  }, [open]);

  const lost = useCallback((words: string) => {
    forgetSetupCode();
    setCode(null);
    setFirst(null);
    setGateSaid(words);
  }, []);

  if (open === null || open === "closed") {
    return (
      <SetupFrame>
        <p className="caption setup-page__waiting" role="status">
          Checking…
        </p>
      </SetupFrame>
    );
  }
  if (open !== "open") {
    return (
      <SetupFrame>
        <section className="setup-card">
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={() => setAsks((n) => n + 1)}>
                Try again
              </Button>
            }
          >
            Autopilot cannot read its setup right now. Try again in a moment.
          </Notice>
        </section>
      </SetupFrame>
    );
  }
  if (code === null) {
    return (
      <CodeGate
        said={gateSaid}
        onOpened={(given, progress) => {
          setGateSaid(null);
          setFirst(progress);
          setCode(given);
        }}
      />
    );
  }
  return <Steps code={code} first={first} account={account} onLost={lost} />;
}

/** The page around setup: the brand over one column, on the glow. */
function SetupFrame({ children }: { children: ReactNode }) {
  return (
    <main className="setup-page glow">
      <BrandMark size="large" />
      <div className="setup-page__column">{children}</div>
    </main>
  );
}

/** The first step: the code Autopilot printed in its log. Nothing else is shown without it. */
function CodeGate({ said, onOpened }: { said: string | null; onOpened(code: string, progress: SetupProgress): void }) {
  const ids = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = problem ?? said;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const code = setupCodeOf(typed);
    if (code === null) {
      setProblem("A setup code is 12 letters and digits, such as 7K4M-9QWX-2RTB.");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const progress = await getSetupProgress(code);
      if (!keepSetupCode(code)) {
        setProblem("This browser keeps nothing for this page, and setup needs that. Allow site data for this address, then try again.");
        return;
      }
      onOpened(code, progress);
    } catch (cause) {
      setProblem(failureWords(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SetupFrame>
      <form className="setup-card" onSubmit={(event) => void submit(event)} aria-labelledby={`${ids}-title`}>
        <div className="setup-card__words">
          <h1 className="setup-card__title" id={`${ids}-title`}>
            Set up Autopilot
          </h1>
          <p className="setup-card__lead">
            When Autopilot started, it printed a setup code in its log. Enter it here: it lets only the person who
            started Autopilot set it up.
          </p>
        </div>
        <label className="field">
          <span className="field__label">Setup code</span>
          <input
            className="field__input setup-code"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder="XXXX-XXXX-XXXX"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            required
            aria-describedby={`${ids}-hint`}
          />
          <span className="field__hint" id={`${ids}-hint`}>
            The line reads: Open this address followed by /setup and enter the code.
          </span>
        </label>
        {shown !== null && (
          <p className="tool-form__error" role="alert">
            {shown}
          </p>
        )}
        <div className="setup-card__actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Checking…" : "Continue"}
          </Button>
        </div>
        {SAMPLE_DATA && <p className="caption">Sample data. The code is 7K4M-9QWX-2RTB.</p>}
      </form>
    </SetupFrame>
  );
}

type StepState = "done" | "next" | "waiting";

/** The checklist, from the code on. */
function Steps({
  code,
  first,
  account,
  onLost,
}: {
  code: string;
  first: SetupProgress | null;
  account: SetupAccount;
  onLost(words: string): void;
}) {
  const path = usePath();
  const [progress, setProgress] = useState<SetupProgress | null>(first);
  const [problem, setProblem] = useState<string | null>(null);
  const [githubSaid, setGithubSaid] = useState<string | null>(null);

  const refused = useCallback(
    (cause: unknown): string => {
      if (cause instanceof ApiError && cause.said === "wrong code") onLost(cause.message);
      if (cause instanceof ApiError && cause.said === "setup is done") {
        forgetSetupCode();
        navigate(withSample("/"), { replace: true });
      }
      return failureWords(cause);
    },
    [onLost],
  );

  const refresh = useCallback(() => {
    getSetupProgress(code).then(
      (now) => {
        setProgress((was) => (was?.done ? was : now));
        setProblem(null);
      },
      (cause: unknown) => setProblem(refused(cause)),
    );
  }, [code, refused]);

  // Read when shown unless the code was just checked, when someone signs in, after each save
  // (Settings' own forms), and when the tab is looked at again: the App may have been installed
  // on GitHub meanwhile.
  const signedIn = account.kind === "in" ? account.session.login : null;
  useEffect(() => {
    if (first === null || signedIn !== null) refresh();
  }, [first, signedIn, refresh]);
  useEffect(() => onActed(refresh), [refresh]);
  useEffect(() => {
    const onShown = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onShown);
    return () => document.removeEventListener("visibilitychange", onShown);
  }, [refresh]);

  // Back from GitHub with the App made: its code is traded for the App, once.
  useEffect(() => {
    if (path !== SETUP_GITHUB_PATH) return;
    const query = new URLSearchParams(window.location.search);
    const githubCode = query.get("code") ?? "";
    const state = query.get("state") ?? "";
    navigate(withSample(SETUP_PATH), { replace: true });
    if (githubCode === "" || state === "" || traded.has(githubCode)) return;
    traded.add(githubCode);
    finishAppSetup(code, githubCode, state).then(
      (now) => {
        setProgress(now);
        setGithubSaid(null);
      },
      (cause: unknown) => setGithubSaid(refused(cause)),
    );
  }, [path, code, refused]);

  if (progress === null) {
    return (
      <SetupFrame>
        <section className="setup-card">
          {problem === null ? (
            <p className="caption" role="status">
              Loading…
            </p>
          ) : (
            <Notice
              action={
                <Button variant="tertiary" size="compact" onClick={refresh}>
                  Try again
                </Button>
              }
            >
              {problem}
            </Notice>
          )}
        </section>
      </SetupFrame>
    );
  }
  return (
    <ResourceProvider>
      <Checklist
        code={code}
        progress={progress}
        account={account}
        problem={problem}
        githubSaid={githubSaid}
        onProgress={(now) => {
          if (now.done) forgetSetupCode();
          setProgress(now);
        }}
        onRefresh={refresh}
        onRefused={refused}
      />
    </ResourceProvider>
  );
}

function Checklist({
  code,
  progress,
  account,
  problem,
  githubSaid,
  onProgress,
  onRefresh,
  onRefused,
}: {
  code: string;
  progress: SetupProgress;
  account: SetupAccount;
  problem: string | null;
  githubSaid: string | null;
  onProgress(progress: SetupProgress): void;
  onRefresh(): void;
  onRefused(cause: unknown): string;
}) {
  const [address, setAddress] = useState(() => progress.address ?? window.location.origin);
  const addressOk = progress.github !== null || setupAddressOf(address) !== null;
  const me = account.kind === "in" ? account.session : null;
  const admin = progress.github !== null && me !== null && progress.admin === me.login && me.role === "admin";
  const ready = progress.github !== null && admin && progress.linear && progress.claude;

  const states: Record<StepKey, StepState> = {
    address: addressOk ? "done" : "next",
    github: progress.github !== null ? "done" : addressOk ? "next" : "waiting",
    signin: admin ? "done" : progress.github !== null ? "next" : "waiting",
    linear: progress.linear ? "done" : admin ? "next" : "waiting",
    claude: progress.claude ? "done" : admin && progress.linear ? "next" : "waiting",
    codex: progress.codex ? "done" : !progress.done && admin && progress.linear && progress.claude ? "next" : "waiting",
    finish: progress.done ? "done" : ready ? "next" : "waiting",
  };

  return (
    <SetupFrame>
      <section className="setup-card" aria-labelledby="setup-title">
        {progress.done ? (
          <div className="setup-card__words">
            <span className="setup-card__done-mark" aria-hidden="true">
              <CheckIcon />
            </span>
            <h1 className="setup-card__title" id="setup-title">
              Autopilot is set up
            </h1>
            <p className="setup-card__lead">
              Label a Linear ticket autopilot, or send one from Home, and Autopilot takes it from there. Everything set
              here can be changed in Settings.
            </p>
            <div className="setup-card__actions">
              <ButtonLink variant="primary" {...routeTo(withSample("/"))}>
                Go to Home
              </ButtonLink>
            </div>
          </div>
        ) : (
          <div className="setup-card__words">
            <h1 className="setup-card__title" id="setup-title">
              Set up Autopilot
            </h1>
            <p className="setup-card__lead">A few steps, once. Each is ticked as it is done.</p>
          </div>
        )}
        {problem !== null && (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={onRefresh}>
                Try again
              </Button>
            }
          >
            {problem}
          </Notice>
        )}
        <ol className="setup-steps" role="list">
          <AddressStep state={states.address} progress={progress} address={address} onAddress={setAddress} />
          <GitHubStep
            state={states.github}
            code={code}
            address={address}
            progress={progress}
            said={githubSaid}
            onRefresh={onRefresh}
            onRefused={onRefused}
          />
          <SignInStep state={states.signin} progress={progress} account={account} />
          <ConnectorStep step="linear" state={states.linear} done={progress.done} />
          <ConnectorStep step="claude" state={states.claude} done={progress.done} />
          <ConnectorStep step="codex" state={states.codex} done={progress.done} />
          <FinishStep state={states.finish} code={code} onProgress={onProgress} onRefused={onRefused} />
        </ol>
      </section>
    </SetupFrame>
  );
}

type StepKey = "address" | "github" | "signin" | "linear" | "claude" | "codex" | "finish";

const ORDER: readonly StepKey[] = ["address", "github", "signin", "linear", "claude", "codex", "finish"];

const STATE_WORDS: Record<StepState, string> = { done: "Done", next: "Next", waiting: "Not yet" };

/** One line of the list: its tick or number, its name, a line on how it stands, and what to do when it is next. */
function Step({
  step,
  name,
  optional = false,
  state,
  line,
  children,
}: {
  step: StepKey;
  name: string;
  optional?: boolean;
  state: StepState;
  line: ReactNode;
  children?: ReactNode;
}) {
  const ids = useId();
  return (
    <li className="setup-step" data-state={state} aria-labelledby={`${ids}-name`}>
      <span className="setup-step__mark" aria-hidden="true">
        {state === "done" ? <CheckIcon /> : ORDER.indexOf(step) + 1}
      </span>
      <div className="setup-step__body">
        <h2 className="setup-step__name" id={`${ids}-name`}>
          {name}
          {optional && <span className="caption"> · optional</span>}
          <span className="visually-hidden">, {STATE_WORDS[state]}</span>
        </h2>
        <div className="setup-step__line">{line}</div>
        {children}
      </div>
    </li>
  );
}

function AddressStep({
  state,
  progress,
  address,
  onAddress,
}: {
  state: StepState;
  progress: SetupProgress;
  address: string;
  onAddress(address: string): void;
}) {
  const ids = useId();
  if (progress.github !== null) {
    return <Step step="address" name="Address" state="done" line={progress.address ?? address} />;
  }
  return (
    <Step
      step="address"
      name="Address"
      state={state}
      line="Where people open Autopilot. GitHub sends them back here after they sign in."
    >
      <label className="field setup-step__field">
        <span className="visually-hidden">Autopilot's address</span>
        <input
          className="field__input"
          type="url"
          value={address}
          onChange={(event) => onAddress(event.target.value)}
          spellCheck={false}
          aria-describedby={`${ids}-hint`}
          aria-invalid={state === "next"}
        />
        <span className="field__hint" id={`${ids}-hint`}>
          {state === "next"
            ? "Give the address as the browser shows it: https:// or http://, then the name, and nothing after it."
            : "Filled in from this page's address. Change it if people open Autopilot at another one."}
        </span>
      </label>
    </Step>
  );
}

function GitHubStep({
  state,
  code,
  address,
  progress,
  said,
  onRefresh,
  onRefused,
}: {
  state: StepState;
  code: string;
  address: string;
  progress: SetupProgress;
  said: string | null;
  onRefresh(): void;
  onRefused(cause: unknown): string;
}) {
  const ids = useId();
  // Who owns the App, chosen on purpose: a person's App can be installed only on their own
  // repositories, so an organization is the default, and its name is asked for.
  const [owner, setOwner] = useState<"organization" | "account">("organization");
  const [org, setOrg] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const app = progress.github;
  const chosen = owner === "account" || org.trim() !== "";

  if (app !== null) {
    const installed =
      app.repositories === null
        ? "Where it is installed cannot be read right now."
        : app.repositories === 0
          ? "Not installed on any repository yet."
          : `Installed on ${app.repositories} ${app.repositories === 1 ? "repository" : "repositories"}.`;
    return (
      <Step step="github" name="GitHub App" state="done" line={`${app.name}, under ${app.owner}`}>
        {!progress.done && app.organization === false && (
          <p className="caption">
            {app.owner} is a personal account, so the App can be installed only on its repositories. To use an
            organization&apos;s, start setup again with the organization chosen.
          </p>
        )}
        {!progress.done && (
          <div className="setup-step__row">
            <span className="caption">{installed}</span>
            <ExternalLink href={app.installUrl}>Install the App on your repositories</ExternalLink>
            <Button variant="tertiary" size="compact" onClick={onRefresh}>
              Check again
            </Button>
          </div>
        )}
        {!progress.done && app.permissionsUrl !== undefined && (
          <p className="caption">
            Optional: to match people to their Linear accounts by email, add Email addresses, read-only, on{" "}
            <ExternalLink href={app.permissionsUrl}>the App&apos;s permissions page</ExternalLink>. GitHub does not let
            setup ask for it.
          </p>
        )}
      </Step>
    );
  }

  const create = async () => {
    const where = setupAddressOf(address);
    if (where === null || !chosen) return;
    setBusy(true);
    setProblem(null);
    try {
      const form = await startAppSetup(code, where, owner === "organization" ? org.trim() : null);
      if (SAMPLE_DATA) {
        // No GitHub here: straight back, as GitHub comes back once the App is made.
        const back = new URL(form.action, window.location.href).searchParams.get("state") ?? "";
        navigate(withSample(`${SETUP_GITHUB_PATH}?code=sample-app-code&state=${encodeURIComponent(back)}`));
        setBusy(false);
        return;
      }
      // GitHub makes the App from the manifest, then sends the browser back to /setup/github.
      browser.post(form.action, { manifest: form.manifest });
    } catch (cause) {
      setProblem(onRefused(cause));
      setBusy(false);
    }
  };

  const shown = problem ?? said;
  return (
    <Step
      step="github"
      name="GitHub App"
      state={state}
      line="Autopilot makes its own GitHub App, with the permissions it needs. You confirm it on GitHub, then come back here."
    >
      {state === "next" && (
        <>
          <fieldset className="field setup-step__field">
            <legend className="field__label">Who owns the App</legend>
            <label className="choice">
              <input
                type="radio"
                name={`${ids}-owner`}
                checked={owner === "organization"}
                onChange={() => setOwner("organization")}
              />
              <span>An organization</span>
            </label>
            <div className="field setup-owner__detail">
              <input
                className="field__input"
                aria-label="Organization name"
                value={org}
                onChange={(event) => setOrg(event.target.value)}
                placeholder="example-org"
                spellCheck={false}
                autoCapitalize="none"
                disabled={owner !== "organization"}
                required={owner === "organization"}
                aria-describedby={`${ids}-org-hint`}
              />
              <span className="field__hint" id={`${ids}-org-hint`}>
                The organization whose repositories Autopilot works on, as GitHub writes it. You need to be one of its
                owners or App managers.
              </span>
            </div>
            <label className="choice">
              <input
                type="radio"
                name={`${ids}-owner`}
                checked={owner === "account"}
                onChange={() => setOwner("account")}
                aria-describedby={`${ids}-account-hint`}
              />
              <span>My own account</span>
            </label>
            <span className="field__hint setup-owner__detail" id={`${ids}-account-hint`}>
              The App can then be installed only on your own repositories, not on an organization&apos;s.
            </span>
          </fieldset>
          {shown !== null && (
            <p className="tool-form__error" role="alert">
              {shown}
            </p>
          )}
          <div className="setup-step__row">
            <Button variant="primary" icon={<ProviderMark />} disabled={busy || !chosen} onClick={() => void create()}>
              {busy ? "Opening GitHub…" : "Create the GitHub App"}
            </Button>
          </div>
        </>
      )}
    </Step>
  );
}

function SignInStep({ state, progress, account }: { state: StepState; progress: SetupProgress; account: SetupAccount }) {
  const leaving = useSyncExternalStore(onLeavingToSignIn, isLeavingToSignIn);
  const [problem, setProblem] = useState<string | null>(null);
  if (state === "done") {
    return <Step step="signin" name="Sign in" state="done" line={`Signed in as ${progress.admin}, the first admin`} />;
  }
  const me = account.kind === "in" ? account.session.login : null;
  const said =
    problem ??
    (account.kind === "none"
      ? account.said
      : account.kind === "refused"
        ? noAccessWords(account.refused)
        : me !== null && progress.admin !== null && progress.admin !== me
          ? `You are signed in as ${me}. Only ${progress.admin}, who began this setup, can go on with it.`
          : null);
  const begin = () => {
    setProblem(null);
    beginSignIn().catch((cause: unknown) => setProblem(failureWords(cause)));
  };
  return (
    <Step
      step="signin"
      name="Sign in"
      state={state}
      line={`Sign in with ${SIGN_IN_PROVIDER}. You become Autopilot's first admin; the organization's members can sign in once setup is done.`}
    >
      {state === "next" && (
        <>
          {said !== null && (
            <p className="tool-form__error" role="alert">
              {said}
            </p>
          )}
          <div className="setup-step__row">
            <Button
              variant="primary"
              icon={<ProviderMark />}
              disabled={leaving || account.kind === "waiting"}
              onClick={begin}
            >
              {account.kind === "waiting" ? "Signing in…" : `Sign in with ${SIGN_IN_PROVIDER}`}
            </Button>
          </div>
        </>
      )}
    </Step>
  );
}

const CONNECTOR_STEPS: Record<"linear" | "claude" | "codex", { name: string; line: string; done: string; optional?: true }> = {
  linear: {
    name: "Linear",
    line: "Where tickets come from: an API key, and the team Autopilot works on.",
    done: "Key and team saved",
  },
  claude: {
    name: "Claude",
    line: "Plans each ticket and writes the change: the token claude setup-token prints, or an Anthropic API key.",
    done: "Saved",
  },
  codex: {
    name: "Codex",
    line: "Reviews each pull request Autopilot opens. You can add it later in Settings.",
    done: "Key saved",
    optional: true,
  },
};

/** Linear, Claude or Codex: Settings' own form for it, with its checks and its Test. */
function ConnectorStep({ step, state, done }: { step: ConnectorKey & keyof typeof CONNECTOR_STEPS; state: StepState; done: boolean }) {
  const words = CONNECTOR_STEPS[step];
  const [opened, setOpened] = useState(false);
  const shown = !done && (state === "next" || (state === "done" && opened));
  return (
    <Step
      step={step}
      name={words.name}
      optional={words.optional}
      state={state}
      line={
        state === "done" && !done ? (
          <span className="setup-step__row">
            <span>{words.done}</span>
            <Button variant="tertiary" size="compact" onClick={() => setOpened((now) => !now)} aria-expanded={opened}>
              {opened ? "Close" : "Change"}
            </Button>
          </span>
        ) : state === "done" ? (
          words.done
        ) : (
          words.line
        )
      }
    >
      {shown && <ConnectorBody connector={step} />}
    </Step>
  );
}

function ConnectorBody({ connector }: { connector: ConnectorKey }) {
  const now = useNow();
  const ids = useId();
  const kept = useResource(CONNECTORS_CONFIG_KEY, getConnectorsConfig, { refreshMs: 10_000 });
  if (kept.data === null) {
    return kept.error === null ? (
      <p className="caption" role="status">
        Loading…
      </p>
    ) : (
      <Notice
        action={
          <Button variant="tertiary" size="compact" onClick={kept.reload}>
            Try again
          </Button>
        }
      >
        {kept.error}
      </Notice>
    );
  }
  return (
    <div className="setup-step__form">
      <span className="visually-hidden" id={`${ids}-name`}>
        {CONNECTOR_STEPS[connector as keyof typeof CONNECTOR_STEPS].name}
      </span>
      <ConnectorForm connector={connector} config={kept.data} now={now} labelledBy={`${ids}-name`} essentials />
    </div>
  );
}

function FinishStep({
  state,
  code,
  onProgress,
  onRefused,
}: {
  state: StepState;
  code: string;
  onProgress(progress: SetupProgress): void;
  onRefused(cause: unknown): string;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const finish = async () => {
    setBusy(true);
    setProblem(null);
    try {
      onProgress(await finishSetup(code));
    } catch (cause) {
      setProblem(onRefused(cause));
    } finally {
      setBusy(false);
    }
  };
  if (state === "done") return <Step step="finish" name="Finish" state="done" line="The setup code is spent." />;
  return (
    <Step
      step="finish"
      name="Finish"
      state={state}
      line={
        state === "next"
          ? "The setup code stops working, and Autopilot opens on Home."
          : "Once GitHub, signing in, Linear and Claude are done."
      }
    >
      {state === "next" && (
        <>
          {problem !== null && (
            <p className="tool-form__error" role="alert">
              {problem}
            </p>
          )}
          <div className="setup-step__row">
            <Button variant="primary" disabled={busy} onClick={() => void finish()}>
              {busy ? "Finishing…" : "Finish setup"}
            </Button>
          </div>
        </>
      )}
    </Step>
  );
}
