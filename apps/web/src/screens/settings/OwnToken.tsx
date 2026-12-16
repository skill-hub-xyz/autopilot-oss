import { useId, useState, type FormEvent } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { OwnClaudeToken } from "../../api/types";
import { Button } from "../../components/Button";
import { CountedText } from "../../components/CountedText";
import { AlertIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Tone } from "../../lib/labels";
import { removeOwnToken, saveOwnToken, testOwnToken } from "./team-api";
import "./settings.css";
import "./team.css";

/**
 * Settings, Your account: the person's own Claude token (Team, step 3). A Claude plan is one
 * person's, so their runs use their own token. Typed here, it is held in this form's state only
 * until the save answers, sent in the request's body alone, and never shown again: the page shows
 * whether it is set, its last four characters, its kind, when it changed, and its last test.
 *
 * Its parts (the steps, the field, Test and what each said) are Home's welcome card's too
 * (screens/home/TokenWelcome.tsx): one field and one Test, wherever a person adds their token.
 */

/** The longest value the field takes: the server's own bound. */
const VALUE_MAX = 400;

const PROOF: Record<NonNullable<OwnClaudeToken["proof"]>, { label: string; tone: Tone }> = {
  unproven: { label: "Saved, not yet proven", tone: "attention" },
  proven: { label: "Proven in a worker", tone: "success" },
  failed: { label: "Failed in a worker", tone: "error" },
};

const KIND = { subscription: "a Claude plan", api_key: "an API key, paid by the token" } as const;

/** How it stands, in one line, without its value. */
function standsLine(token: OwnClaudeToken, now: number): string {
  if (token.state === "not-set") return "Not set";
  const parts = ["Set", `ends with ••••${token.last4 ?? ""}`];
  if (token.changedAt !== null) parts.push(`changed ${formatAgo(token.changedAt, now)}`);
  return parts.join(" · ");
}

/** What their runs use meanwhile, or what it is. */
function runsLine(token: OwnClaudeToken): string {
  if (token.canSave !== "yes" && token.state === "not-set") return "Your runs use the shared token in Settings, Connectors.";
  if (token.state === "set") return `Your runs use it${token.kind === null ? "" : `: it signs in with ${KIND[token.kind]}`}.`;
  return token.without === "shared"
    ? "Your runs use the shared token in Settings, Connectors, which is yours. Add your own to keep them on your own plan."
    : "Your runs use your own Claude plan, so they wait until you add your token. Each starts by itself once it is here.";
}

/** The last test, in a line. */
export function testLine(token: OwnClaudeToken, now: number): string | null {
  const test = token.test;
  if (test === null) return null;
  if (test.state === "running") return `A worker is asking Claude for one word with it, started ${formatAgo(test.at, now)}.`;
  if (test.state === "lost") return `The test started ${formatAgo(test.at, now)} never reported. Test again.`;
  if (test.state === "passed") return `Claude answered a worker with it ${formatAgo(test.at, now)}.`;
  return `Claude refused it in a worker ${formatAgo(test.at, now)}${test.detail ? `: ${test.detail}` : "."}`;
}

/** Whether a worker proved it, as Connectors marks a value. Nothing while it is not set. */
export function ProofMark({ token }: { token: OwnClaudeToken }) {
  return token.proof === null ? null : <StatusMark tone={PROOF[token.proof].tone} label={PROOF[token.proof].label} />;
}

/**
 * How a person gets their token, in two steps, checked against what the save takes and the test
 * proves: a plan token (`claude setup-token`, sk-ant-oat…) or an API key (sk-ant-api…). Settings
 * and Home's card show the same; the ticket that waits for a token leads here.
 */
export function TokenSteps() {
  return (
    <ol className="token-steps">
      <li>
        On your own computer, with Claude Code installed, run <code>claude setup-token</code> and sign in with your Claude plan.
        It prints a token that starts with <code>sk-ant-oat</code> and lasts a year. Or use an API key from the Claude Console:
        it starts with <code>sk-ant-api</code> and is paid by the token.
      </li>
      <li>Paste it below and press Save, then Test: a worker asks Claude for one word with it.</li>
    </ol>
  );
}

type Busy = "saving" | "removing" | "testing" | null;

/** What the last action said: the server's sentence, or why it failed. */
type Said = { text: string; bad: boolean } | null;

/** Saving, testing and removing a person's own token, and what each said, for the parts below. */
export interface TokenActs {
  busy: Busy;
  said: Said;
  /** Saves it. True when the server took it. */
  save: (value: string) => Promise<boolean>;
  test: () => Promise<boolean>;
  remove: () => Promise<boolean>;
  /** Clears what the last action said. */
  hush: () => void;
}

export function useTokenActs(): TokenActs {
  const [busy, setBusy] = useState<Busy>(null);
  const [said, setSaid] = useState<Said>(null);

  async function act(work: () => Promise<{ said?: string }>, kind: Exclude<Busy, null>, done?: string): Promise<boolean> {
    setBusy(kind);
    setSaid(null);
    try {
      const answer = await work();
      setSaid({ text: answer.said ?? done ?? "", bad: false });
      return true;
    } catch (cause) {
      if (cause instanceof SignedOutError) return false;
      setSaid({ text: failureWords(cause), bad: true });
      return false;
    } finally {
      setBusy(null);
    }
  }

  return {
    busy,
    said,
    save: (value) => act(() => saveOwnToken(value), "saving"),
    test: () => act(async () => (await testOwnToken(), {}), "testing", "A worker is asking Claude for one word with your token."),
    remove: () => act(removeOwnToken, "removing"),
    hush: () => setSaid(null),
  };
}

/** What the last action said, under the buttons. */
export function SaidLine({ said }: { said: Said }) {
  if (said === null || said.text === "") return null;
  return (
    <p className={said.bad ? "tool-form__error" : "tool-form__done"} role={said.bad ? "alert" : "status"}>
      {said.text}
    </p>
  );
}

/**
 * The token's one field: a password box, its hint, and Save (and Cancel, where `onCancel` is
 * given). Its shape is checked here first, as the server checks it. The value leaves the page as
 * soon as the save answers, whatever it said.
 */
export function TokenForm({
  token,
  acts,
  onCancel,
  onSaved,
  shortHint = false,
}: {
  token: OwnClaudeToken;
  acts: TokenActs;
  onCancel?: () => void;
  onSaved?: () => void;
  /** The steps are shown above it: the hint does not say them again. */
  shortHint?: boolean;
}) {
  const ids = useId();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const typed = value.trim();
    if (!/^sk-ant-\S{20,}$/.test(typed)) {
      setError("That is not a Claude token: it starts with sk-ant-. Make one with claude setup-token in your own terminal.");
      return;
    }
    setError(null);
    const saved = await acts.save(typed);
    // The value leaves the page as soon as the save answers, whatever it said.
    setValue("");
    if (saved) onSaved?.();
  }

  return (
    <form className="tool-form__fields" onSubmit={(event) => void submit(event)} noValidate autoComplete="off">
      <div className="field">
        <label className="field__label" htmlFor={`${ids}-value`}>
          {token.state === "set" ? "New Claude token" : "Your Claude token"}
        </label>
        <CountedText
          line
          id={`${ids}-value`}
          aria-describedby={`${ids}-hint`}
          className="field__input"
          type="password"
          value={value}
          max={VALUE_MAX}
          placeholder="sk-ant-…"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onText={setValue}
        />
      </div>
      <span className="field__hint" id={`${ids}-hint`}>
        {shortHint
          ? "Kept encrypted, never shown again; only a test in a worker proves it."
          : "The token claude setup-token prints in your own terminal, signed in to your own Claude plan, or an Anthropic API key of your own. Kept encrypted, never shown again; only a test in a worker proves it."}
      </span>
      {error !== null && (
        <p className="tool-form__error" role="alert">
          {error}
        </p>
      )}
      <div className="tool-form__actions">
        <Button variant="primary" size="compact" type="submit" disabled={acts.busy !== null}>
          {acts.busy === "saving" ? "Saving…" : "Save"}
        </Button>
        {onCancel !== undefined && (
          <Button
            variant="tertiary"
            size="compact"
            disabled={acts.busy !== null}
            onClick={() => {
              setValue("");
              setError(null);
              onCancel();
            }}
          >
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** Test: one small worker task that reads the token as a run does, and asks Claude for one word. */
export function TokenTest({ token, acts }: { token: OwnClaudeToken; acts: TokenActs }) {
  const running = token.test?.state === "running";
  return (
    <Button variant="secondary" size="compact" disabled={acts.busy !== null || running} onClick={() => void acts.test()}>
      {acts.busy === "testing" ? "Starting the test…" : running ? "Testing…" : "Test"}
    </Button>
  );
}

export function OwnToken({ token }: { token: OwnClaudeToken }) {
  const ids = useId();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const acts = useTokenActs();
  const canSave = token.canSave === "yes";
  // While their runs wait for it, the steps say how to get one, as Home's card does.
  const steps = token.state === "not-set" && canSave && token.without === "waits";

  const test = testLine(token, now);
  return (
    <div className="own-token" role="group" aria-labelledby={`${ids}-line`}>
      <div className="connector-field__head">
        <p className="person-row__value" id={`${ids}-line`}>
          {standsLine(token, now)}
        </p>
        <ProofMark token={token} />
      </div>
      <span className="caption">{runsLine(token)}</span>
      {test !== null && <span className="caption">{test}</span>}
      {steps && <TokenSteps />}
      {token.canSave === "no-permission" && (
        <p className="team-callout" role="note">
          <span className="team-callout__icon">
            <AlertIcon />
          </span>
          <span className="team-callout__line">
            This install cannot keep personal tokens yet: its AWS permissions lack it. An admin applies the change in the install
            guide.
          </span>
        </p>
      )}
      {token.canSave === "no-bucket" && <span className="caption">This cannot be saved yet: Autopilot has no bucket to keep it in.</span>}
      {open ? (
        <TokenForm token={token} acts={acts} shortHint={steps} onCancel={() => setOpen(false)} onSaved={() => setOpen(false)} />
      ) : (
        <div className="tool-form__actions">
          <Button
            variant={token.state === "set" || token.without === "shared" ? "tertiary" : "primary"}
            size="compact"
            disabled={!canSave || acts.busy !== null}
            onClick={() => {
              acts.hush();
              setOpen(true);
            }}
          >
            {token.state === "set" ? "Replace" : "Add your Claude token"}
          </Button>
          {token.state === "set" && (
            <>
              <TokenTest token={token} acts={acts} />
              <Button variant="tertiary" size="compact" disabled={acts.busy !== null} onClick={() => void acts.remove()}>
                {acts.busy === "removing" ? "Removing…" : "Remove"}
              </Button>
            </>
          )}
        </div>
      )}
      <SaidLine said={acts.said} />
    </div>
  );
}
