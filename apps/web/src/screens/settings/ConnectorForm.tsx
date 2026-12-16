import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import type {
  ConnectorField,
  ConnectorFieldKey,
  ConnectorKey,
  ConnectorsConfigData,
  CredentialTest,
  OpenAIKeyView,
  SaveConnectorFieldRequest,
} from "../../api/types";
import { CountedText } from "../../components/CountedText";
import { Button } from "../../components/Button";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import type { Tone } from "../../lib/labels";
import { chooseOpenAIKey, putBackConnectorField, saveConnectorField, testAdminKey, testCredentials } from "./api";

/**
 * A connector's form on Settings, Connectors: each value it runs on, set or replaced here and
 * kept in AWS Secrets Manager. A value typed here is held in this form's state only until the
 * save answers, sent in the request's body alone, and never shown again: the page shows whether
 * it is set, its last four characters, and who changed it when.
 */

interface FieldWords {
  label: string;
  hint: string;
  /** What the page says while the save is under way. */
  checking: string;
  placeholder: string;
}

const FIELD_WORDS: Record<ConnectorFieldKey, FieldWords> = {
  "linear-api-key": {
    label: "API key",
    hint: "A Linear personal API key. Linear is asked whose it is before it is saved.",
    checking: "Checking with Linear…",
    placeholder: "lin_api_…",
  },
  "linear-webhook-secret": {
    label: "Webhook signing secret",
    hint: "From the webhook in Linear's settings. After a change, webhooks signed with the one before are still taken until one signed with the new one comes, for a day at most.",
    checking: "Saving…",
    placeholder: "lin_wh_…",
  },
  "linear-team": {
    label: "Team",
    hint: "The key of the Linear team whose tickets Autopilot works on. Linear is asked that it exists before it is saved.",
    checking: "Checking with Linear…",
    placeholder: "ENG",
  },
  "github-app": {
    label: "App id and private key",
    hint: "Saved together. GitHub is asked to sign in as the App, and that it is still installed on every repository, before they are saved.",
    checking: "Checking with GitHub…",
    placeholder: "",
  },
  "github-client-secret": {
    label: "Client secret for signing in",
    hint: "A wrong one would stop everyone signing in, so it is saved only once GitHub confirms it.",
    checking: "Checking with GitHub…",
    placeholder: "Kept encrypted",
  },
  "claude-token": {
    label: "Token or API key",
    hint: "The token claude setup-token prints, or an Anthropic API key. Its form is checked; only a test in a worker proves it.",
    checking: "Saving…",
    placeholder: "sk-ant-…",
  },
  "codex-key": {
    label: "API key",
    hint: "An OpenAI API key. OpenAI is asked that it takes the key before it is saved.",
    checking: "Checking with OpenAI…",
    placeholder: "sk-…",
  },
  "openai-admin-key": {
    label: "OpenAI admin key",
    hint: "An admin key of the OpenAI organization, from its admin keys page. OpenAI is asked to read one day's costs with it before it is saved.",
    checking: "Checking with OpenAI…",
    placeholder: "sk-admin-…",
  },
};

/** Optional fields: the card works without them. */
const OPTIONAL: readonly ConnectorFieldKey[] = ["openai-admin-key"];

/** Shown in Settings, not in first-run setup: optional there too. */
const SETTINGS_ONLY: readonly ConnectorFieldKey[] = ["linear-webhook-secret"];

const FIELDS_OF: Record<Exclude<ConnectorKey, "aws">, ConnectorFieldKey[]> = {
  linear: ["linear-api-key", "linear-webhook-secret", "linear-team"],
  github: ["github-app", "github-client-secret"],
  claude: ["claude-token"],
  codex: ["codex-key", "openai-admin-key"],
};

const NAMES: Record<ConnectorKey, string> = { linear: "Linear", github: "GitHub", aws: "AWS", claude: "Claude", codex: "Codex" };

const PROOF: Record<NonNullable<ConnectorField["proof"]>, { label: string; tone: Tone }> = {
  unproven: { label: "Saved, not yet proven", tone: "attention" },
  proven: { label: "Proven in a worker", tone: "success" },
  failed: { label: "Failed in a worker", tone: "error" },
};

/** How a field stands, in one line, without its value. */
export function fieldLine(field: ConnectorField, now: number): string {
  const changed = field.changedAt && field.changedBy ? ` · changed ${formatAgo(field.changedAt, now)} by ${field.changedBy}` : "";
  if (field.key === "linear-team") return `${field.value ?? "Not set"}${changed}`;
  if (field.state === "not-set") return `Not set${changed}`;
  if (field.state === "unknown") return "Kept · not changed here yet";
  // The record no longer matches the secret: nothing from it is shown as if it did.
  if (field.outsideAt !== null) return `Set · changed outside Autopilot ${formatAgo(field.outsideAt, now)}`;
  const app = field.key === "github-app" && field.value ? `App ${field.value} · key ` : "";
  const ends = field.last4 ? `${app}ends with ••••${field.last4}` : "";
  if (field.changedAt === null) return "Set · not changed here yet";
  return `Set · ${ends}${changed}`;
}

/** One line on a card: the connector's last change here, and what is pending on it. Null: nothing to say. */
export function cardLine(connector: ConnectorKey, config: ConnectorsConfigData, now: number): string | null {
  if (connector === "aws") return null;
  const keys = FIELDS_OF[connector];
  const last = config.history.find((change) => keys.includes(change.field) && change.action !== "tested");
  const parts: string[] = [];
  if (last) {
    const what = last.action === "put back" ? "Put back" : "Changed";
    parts.push(`${what} ${formatAgo(last.at, now)} by ${last.by}`);
  }
  for (const field of config.fields.filter((one) => keys.includes(one.key))) {
    if (field.proof === "unproven") parts.push("not yet proven");
    if (field.proof === "failed") parts.push("failed in a worker");
  }
  if (connector === "linear" && config.webhook) {
    const hook = config.webhook;
    parts.push(hook.oldTaken ? "old signing secret still taken" : hook.proven ? "new signing secret proven" : "only the new signing secret taken");
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

/**
 * `onClose`: opened from a card, with its title and Close, and brought into view. Without it the
 * form is part of a page that names it (first-run setup's steps): `labelledBy` is that name's id,
 * and `essentials` leaves the optional fields for Settings, Linear's signing secret among them:
 * polling covers an install without Linear's webhook.
 */
export function ConnectorForm({
  connector,
  config,
  now,
  onClose,
  labelledBy,
  essentials = false,
}: {
  connector: ConnectorKey;
  config: ConnectorsConfigData;
  now: number;
  onClose?(): void;
  labelledBy?: string;
  essentials?: boolean;
}) {
  const ids = useId();
  const box = useRef<HTMLElement>(null);
  const opened = onClose !== undefined;
  // Under the cards, it may open out of sight, as on a phone: it is brought into view.
  useEffect(() => {
    if (opened) box.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [opened]);
  const title = connector === "aws" ? "AWS" : `Edit ${NAMES[connector]}`;
  return (
    <section ref={box} className="tool-form connector-form" aria-labelledby={opened ? `${ids}-title` : labelledBy}>
      {opened && (
        <div className="connector__head">
          <h2 className="tool-form__title" id={`${ids}-title`}>
            {title}
          </h2>
          <Button variant="tertiary" size="compact" onClick={onClose}>
            Close
          </Button>
        </div>
      )}
      {connector === "aws" ? (
        <AwsLines config={config} />
      ) : (
        <>
          {FIELDS_OF[connector]
            .filter((key) => !OPTIONAL.includes(key) && !(essentials && SETTINGS_ONLY.includes(key)))
            .map((key) => {
              const field = config.fields.find((one) => one.key === key);
              return field ? <FieldRow key={key} field={field} now={now} config={config} /> : null;
            })}
          {(connector === "claude" || connector === "codex") && <CredentialTestPanel test={config.test} now={now} />}
          <p className="caption">
            {connector === "claude" || connector === "codex"
              ? "Used by runs that start from now on. Runs already going keep the one they started with."
              : "Autopilot uses a change at once. Values are kept encrypted and never shown again."}
          </p>
          {FIELDS_OF[connector]
            .filter((key) => !essentials && OPTIONAL.includes(key))
            .map((key) => {
              const field = config.fields.find((one) => one.key === key);
              return field ? <FieldRow key={key} field={field} now={now} config={config} /> : null;
            })}
        </>
      )}
    </section>
  );
}

function AwsLines({ config }: { config: ConnectorsConfigData }) {
  const lines: [string, string | null][] = [
    ["Region", config.aws.region],
    ["Cluster", config.aws.cluster],
    ["Worker task definition", config.aws.taskDefinition],
    ["Read-only role", config.aws.readonlyRole],
    ["Bucket", config.aws.bucket],
  ];
  return (
    <>
      <dl className="connector-form__lines">
        {lines.map(([name, value]) => (
          <div key={name} className="connector-form__line">
            <dt>{name}</dt>
            <dd>{value ?? "Not set"}</dd>
          </div>
        ))}
      </dl>
      <p className="caption">These are set by the infrastructure code, not here.</p>
    </>
  );
}

type Busy = "saving" | "putting-back" | null;

/** For a day after the signing secret changed: which one Linear's webhooks are taken with, and until when. */
function webhookLine(hook: NonNullable<ConnectorsConfigData["webhook"]>, now: number): string {
  if (hook.oldStopped) return "Only the new one is taken: the old one was stopped at once when it was saved.";
  if (hook.proven) return `Only the new one is taken: a webhook signed with it came ${formatAgo(hook.proven, now)}.`;
  const until = new Date(hook.until).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `The old one is still taken until ${until}, or until the first webhook signed with the new one comes.`;
}

/** One field: how it stands, and Set or Replace, which opens its input. */
function FieldRow({ field, now, config }: { field: ConnectorField; now: number; config: ConnectorsConfigData }) {
  const words = FIELD_WORDS[field.key];
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const isTeam = field.key === "linear-team";
  const action = isTeam ? (field.value === null ? "Choose" : "Change") : field.state === "not-set" ? "Set" : "Replace";
  const failedTest = field.proof === "failed";

  async function act(work: () => Promise<{ said: string }>, kind: Exclude<Busy, null>): Promise<boolean> {
    setBusy(kind);
    setSaid(null);
    try {
      const answer = await work();
      setSaid({ text: answer.said, bad: false });
      return true;
    } catch (cause) {
      if (cause instanceof SignedOutError) return false;
      setSaid({ text: failureWords(cause), bad: true });
      return false;
    } finally {
      setBusy(null);
    }
  }

  const putBack = (
    <Button
      variant={failedTest ? "secondary" : "tertiary"}
      size="compact"
      disabled={busy !== null}
      onClick={() => void act(() => putBackConnectorField(field.key), "putting-back")}
    >
      {busy === "putting-back" ? "Putting it back…" : "Put the previous one back"}
    </Button>
  );

  const admin = field.key === "openai-admin-key";
  return (
    <div className="connector-field" aria-labelledby={`${ids}-label`} role="group" id={admin ? "openai-admin-key" : undefined}>
      <div className="connector-field__head">
        <div className="connector-field__text">
          <h3 className="connector-field__label" id={`${ids}-label`}>
            {words.label}
            {OPTIONAL.includes(field.key) && (
              <>
                {" "}
                <span className="caption">· optional</span>
              </>
            )}
          </h3>
          <p className="connector__detail">{fieldLine(field, now)}</p>
          {admin && <p className="connector__detail">Lets Usage show what OpenAI charged, instead of an estimate.</p>}
        </div>
        {field.proof !== null && <StatusMark tone={PROOF[field.proof].tone} label={PROOF[field.proof].label} />}
      </div>
      {field.key === "linear-webhook-secret" && config.webhook && <p className="connector__detail">{webhookLine(config.webhook, now)}</p>}
      {failedTest && field.canPutBack && (
        <Notice action={putBack}>
          {NAMES[field.key === "claude-token" ? "claude" : "codex"]} failed in the worker with this one.
          {config.test?.state === "failed" ? " See the test below." : ""}
        </Notice>
      )}
      {!field.canSave && <p className="field__hint">This cannot be saved from here yet: Autopilot has nowhere to keep it.</p>}
      {open ? (
        <ValueForm
          field={field.key}
          words={words}
          onDone={async (request) => {
            const saved = await act(() => saveConnectorField(field.key, request), "saving");
            if (saved) setOpen(false);
          }}
          busy={busy === "saving"}
          onCancel={() => {
            setOpen(false);
            setSaid(null);
          }}
        />
      ) : (
        <div className="tool-form__actions">
          <Button variant="tertiary" size="compact" disabled={!field.canSave || busy !== null} onClick={() => setOpen(true)}>
            {action}
          </Button>
          {field.canPutBack && !failedTest && putBack}
          {admin && field.state === "set" && <AdminKeyTest disabled={busy !== null} onSaid={setSaid} />}
        </div>
      )}
      {said !== null && (
        <p className={said.bad ? "tool-form__error" : "tool-form__done"} role={said.bad ? "alert" : "status"}>
          {said.text}
        </p>
      )}
      {admin && field.state === "set" && config.openai && <OpenAIKeyLines view={config.openai} now={now} />}
      {admin && <p className="field__hint">An admin key can manage the OpenAI organization. Autopilot only reads costs and usage with it.</p>}
    </div>
  );
}

/** The admin key's Test: one small read of OpenAI's costs by the control function, said where the field says. */
function AdminKeyTest({ disabled, onSaid }: { disabled: boolean; onSaid(said: { text: string; bad: boolean } | null): void }) {
  const [busy, setBusy] = useState(false);
  async function test() {
    setBusy(true);
    onSaid(null);
    try {
      const answer = await testAdminKey();
      onSaid({ text: answer.said, bad: !answer.ok });
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      onSaid({ text: failureWords(cause), bad: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button variant="secondary" size="compact" disabled={disabled || busy} onClick={() => void test()}>
      {busy ? "Reading OpenAI's costs…" : "Test"}
    </Button>
  );
}

/**
 * What the admin key found: which of the account's keys is Autopilot's, or, when none or several
 * matched the Codex key, one choice of them by name; and how the reads of OpenAI's billing go.
 */
function OpenAIKeyLines({ view, now }: { view: OpenAIKeyView; now: number }) {
  const ids = useId();
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  async function choose(id: string) {
    setBusy(id);
    setSaid(null);
    try {
      setSaid({ text: (await chooseOpenAIKey(id)).said, bad: false });
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setSaid({ text: failureWords(cause), bad: true });
    } finally {
      setBusy(null);
    }
  }
  const choosing = view.choices.length > 0 && (view.key === null || view.key.how === "chosen");
  return (
    <>
      {view.key !== null && !choosing && (
        <p className="connector__detail">
          Autopilot's key on the account: {view.key.name}, {view.key.how === "matched" ? "found by its value" : "chosen here"}.
        </p>
      )}
      {view.failed !== null && <p className="connector__detail">{view.failed}</p>}
      {choosing && (
        <fieldset className="field" disabled={busy !== null}>
          <legend className="connector-field__label" id={`${ids}-which`}>
            Which key is Autopilot's?
          </legend>
          <span className="field__hint">Autopilot could not tell from the Codex key saved above which of the account's keys Codex runs with.</span>
          {view.choices.map((one) => (
            <label key={one.id} className="choice">
              <input type="radio" name={`${ids}-key`} checked={view.key?.id === one.id} onChange={() => void choose(one.id)} />
              <span>{one.name}</span>
              {one.project !== null && <span className="choice__note">{one.project}</span>}
            </label>
          ))}
        </fieldset>
      )}
      {said !== null && (
        <p className={said.bad ? "tool-form__error" : "tool-form__done"} role={said.bad ? "alert" : "status"}>
          {said.text}
        </p>
      )}
      {view.readAt !== null && view.readFailed === null && <p className="connector__detail">What OpenAI charged was read {formatAgo(view.readAt, now)}.</p>}
      {view.readFailed !== null && (
        <p className="connector__detail">
          {view.readFailed}
          {view.readAt !== null ? ` Last read ${formatAgo(view.readAt, now)}.` : ""}
        </p>
      )}
    </>
  );
}

/** The most each box takes, in characters: a longer paste is kept and refused, never cut (CountedText). */
const PRIVATE_KEY_MAX = 8_000;
const VALUE_MAX = 400;
const TEAM_KEY_MAX = 10;

/** What is wrong with what was typed, before anything is sent. Null: nothing the page can tell. */
function problemWith(field: ConnectorFieldKey, request: SaveConnectorFieldRequest): string | null {
  if (field === "github-app") {
    if (!/^[1-9]\d{0,11}$/.test((request.appId ?? "").trim())) return "The App id is a number, as GitHub shows it on the App's page.";
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(request.privateKey ?? "")) return "Paste the private key, or choose its .pem file.";
    if ((request.privateKey ?? "").length > PRIVATE_KEY_MAX) return "That is too long to be the App's private key.";
    return null;
  }
  const value = (request.value ?? "").trim();
  if (value === "") return "Type or paste a value first.";
  if (/\s/.test(value)) return "Paste the value alone: no spaces or line breaks.";
  if (value.length > (field === "linear-team" ? TEAM_KEY_MAX : VALUE_MAX)) return "That is too long to be this value.";
  return null;
}

/**
 * The input for one value. Its state is the only place the value is held, and only until the
 * save answers: then it is emptied, whatever the answer. Nothing goes to local or session storage.
 */
function ValueForm({
  field,
  words,
  busy,
  onDone,
  onCancel,
}: {
  field: ConnectorFieldKey;
  words: FieldWords;
  busy: boolean;
  onDone(request: SaveConnectorFieldRequest): Promise<void>;
  onCancel(): void;
}) {
  const ids = useId();
  const [value, setValue] = useState("");
  const [appId, setAppId] = useState("");
  const [key, setKey] = useState("");
  const [keyFile, setKeyFile] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopOld, setStopOld] = useState(false);
  const fileField = useRef<HTMLInputElement>(null);
  const isApp = field === "github-app";
  const isTeam = field === "linear-team";
  const isHook = field === "linear-webhook-secret";

  const forget = () => {
    setValue("");
    setKey("");
    setKeyFile(null);
    if (fileField.current) fileField.current.value = "";
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const request: SaveConnectorFieldRequest = isApp
      ? { appId: appId.trim(), privateKey: key }
      : { value: value.trim(), ...(isHook && stopOld ? { stopOld: true } : {}) };
    const wrong = problemWith(field, request);
    if (wrong !== null) {
      setError(wrong);
      return;
    }
    setError(null);
    try {
      await onDone(request);
    } finally {
      // The value has done its job: it is not kept in the page a moment longer.
      forget();
    }
  }

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 8_000) {
      setError("That file is too large to be a private key.");
      return;
    }
    setKey(await file.text());
    setKeyFile(file.name);
  }

  let inputs: ReactNode;
  if (isApp) {
    inputs = (
      <>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-app`}>
            App id
          </label>
          <input
            id={`${ids}-app`}
            className="field__input"
            inputMode="numeric"
            value={appId}
            maxLength={12}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setAppId(event.target.value)}
          />
        </div>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-key`}>
            Private key
          </label>
          <CountedText
            id={`${ids}-key`}
            aria-describedby={`${ids}-hint`}
            className="field__input field__input--secret"
            value={key}
            rows={4}
            max={PRIVATE_KEY_MAX}
            placeholder={keyFile === null ? "Paste the key, or choose its file" : `Read from ${keyFile}`}
            autoComplete="off"
            spellCheck={false}
            onText={(text) => {
              setKey(text);
              setKeyFile(null);
            }}
          />
          <input
            ref={fileField}
            className="connector-field__file"
            type="file"
            accept=".pem,application/x-pem-file"
            aria-label="Choose the private key's file"
            onChange={(event) => void readFile(event.target.files?.[0])}
          />
        </div>
      </>
    );
  } else {
    inputs = (
      <div className="field">
        <label className="field__label" htmlFor={`${ids}-value`}>
          {isTeam ? "Team key" : `New ${words.label.replace(/^[A-Z](?=[a-z]+\b)/, (start) => start.toLowerCase())}`}
        </label>
        <CountedText
          line
          id={`${ids}-value`}
          aria-describedby={`${ids}-hint`}
          className="field__input"
          type={isTeam ? "text" : "password"}
          value={value}
          max={isTeam ? TEAM_KEY_MAX : VALUE_MAX}
          placeholder={words.placeholder}
          autoComplete="off"
          autoCapitalize={isTeam ? "characters" : "off"}
          spellCheck={false}
          onText={setValue}
        />
      </div>
    );
  }

  return (
    <form className="tool-form__fields" onSubmit={submit} noValidate autoComplete="off">
      {inputs}
      <span className="field__hint" id={`${ids}-hint`}>
        {words.hint}
      </span>
      {isHook && (
        <label className="choice">
          <input type="checkbox" checked={stopOld} disabled={busy} onChange={(event) => setStopOld(event.target.checked)} />
          <span>
            The old one may have leaked: stop taking it at once. If the new one is wrong, no ticket reaches Autopilot until it
            is fixed.
          </span>
        </label>
      )}
      {error !== null && (
        <p className="tool-form__error" role="alert">
          {error}
        </p>
      )}
      <div className="tool-form__actions">
        <Button variant="primary" size="compact" type="submit" disabled={busy}>
          {busy ? words.checking : "Save"}
        </Button>
        <Button
          variant="tertiary"
          size="compact"
          disabled={busy}
          onClick={() => {
            forget();
            onCancel();
          }}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

const TRY_NAMES = { claude: "Claude", codex: "Codex" } as const;

/** Test: one worker asks Claude and Codex for one word each, with what ECS gave it. */
function CredentialTestPanel({ test, now }: { test: CredentialTest | null; now: number }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = test?.state === "running";

  async function start() {
    setBusy(true);
    setError(null);
    try {
      await testCredentials();
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(failureWords(cause));
    } finally {
      setBusy(false);
    }
  }

  let line: ReactNode = "Not tested here yet.";
  if (test?.state === "running") line = `A worker is asking Claude and Codex for one word, started ${formatAgo(test.at, now)}.`;
  else if (test?.state === "lost") line = `Failed: the worker started ${formatAgo(test.at, now)} never reported. Test again.`;
  else if (test) {
    line = (
      <>
        {(["claude", "codex"] as const).map((key) => {
          const tried = test[key];
          if (tried === null) return null;
          return (
            <span key={key} className="connector-test__try">
              <StatusMark tone={tried.ok ? "success" : "error"} label={`${TRY_NAMES[key]} ${tried.ok ? "worked" : "failed"}`} />
              {/* Worked: with what, Claude's kind of sign-in among it. Failed: the service's own reason. */}
              {tried.detail !== "" && <span className="connector__detail">{tried.detail}</span>}
            </span>
          );
        })}
        <span className="connector__detail">Tested {formatAgo(test.at, now)} by {test.by}</span>
      </>
    );
  }

  return (
    <div className="connector-field" role="group" aria-label="Test in a worker">
      <div className="connector-field__head">
        <div className="connector-field__text">
          <h3 className="connector-field__label">Test in a worker</h3>
          <div className="connector-test">{line}</div>
        </div>
      </div>
      <div className="tool-form__actions">
        <Button variant="secondary" size="compact" disabled={busy || running} onClick={() => void start()}>
          {busy ? "Starting the test…" : running ? "Testing…" : "Test"}
        </Button>
      </div>
      {error !== null && (
        <p className="tool-form__error" role="alert">
          {error}
        </p>
      )}
      <p className="caption">The worker gets the token and the key as runs get them, so this is the only true test.</p>
    </div>
  );
}
