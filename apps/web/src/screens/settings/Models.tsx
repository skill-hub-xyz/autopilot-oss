import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isModelId, isModelName, suggestModelName, type ModelCheck, type ModelsRow } from "@autopilot/core/screens";
import { SignedOutError } from "../../api/client";
import { DEFAULT_REFRESH_MS, failureWords, useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { Chip } from "../../components/Chip";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, PlusIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useShell } from "../../shell/useShell";
import { CHECK_LOST, MODELS_KEY, checkModel, getModelsSettings, makeDefaultModel, removeModel } from "./models-api";

/** How often the list is read while a check runs: a server with the change stamp shows its end sooner. */
export const CHECKING_REFRESH_MS = 5_000;

/** How long the end of a check is said over the list: after that it is no news. */
export const CHECK_SAID_MS = 24 * 60 * 60_000;

const dateWords = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** Where a model comes from, in a line. */
const fromWords = (row: ModelsRow): string => {
  if (row.from === "shipped") return "Comes with Autopilot";
  const by = row.addedBy ? `Added by ${row.addedBy}` : "Added here";
  return row.addedAt ? `${by} on ${dateWords(row.addedAt)}` : by;
};

/** What the form starts with: empty, or a failed check's id and name for Try again. */
interface Seed {
  key: number;
  id: string;
  name: string;
}

/**
 * Settings, Models: the Claude models a ticket can be sent with. Those that come with Autopilot
 * are always there; an admin adds another by its id, on the day a lab releases it, and Autopilot
 * adds it once a quick check in a worker shows the Claude sign-in can use it. Every place a
 * person picks a model lists these (the frame's data, GET /api/shell, brings them).
 */
export function Models() {
  const now = useNow();
  const shell = useShell();
  const [fast, setFast] = useState(false);
  const { data, at, loading, error, reload } = useResource(MODELS_KEY, getModelsSettings, {
    refreshMs: fast ? CHECKING_REFRESH_MS : DEFAULT_REFRESH_MS,
  });
  const [form, setForm] = useState<Seed | null>(null);
  const check = data?.check ?? null;
  const running = check?.state === "running";

  useEffect(() => setFast(running), [running]);
  // A check that ends while the page is open changes what every picker offers: the frame is read
  // again at once (a server with the change stamp does so too).
  const was = useRef(running);
  const reloadShell = shell.reload;
  useEffect(() => {
    if (was.current && !running) reloadShell();
    was.current = running;
  }, [running, reloadShell]);

  const open = (id = "", name = "") => setForm({ key: (form?.key ?? 0) + 1, id, name });

  if (data === null) {
    return (
      <div className="settings__section">
        <ModelsIntro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <ul className="tools__list" role="list" aria-busy="true" aria-label="Reading the models">
            {[0, 1].map((i) => (
              <li key={i} className="tool" aria-hidden="true">
                <span className="skeleton" />
                <span className="skeleton" />
              </li>
            ))}
          </ul>
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line="The request failed"
                detail={`The models could not be read. ${error}`}
                action={
                  <Button variant="tertiary" onClick={reload}>
                    Retry
                  </Button>
                }
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="settings__section">
      <ModelsIntro at={at} failed={error !== null} loading={loading} reload={reload}>
        <Button variant="secondary" icon={<PlusIcon />} disabled={running || form !== null} onClick={() => open()}>
          Add a model
        </Button>
      </ModelsIntro>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing the models as they were read.
        </Notice>
      )}
      <CheckEnd check={check} rows={data.models} now={now} onTryAgain={(failed) => open(failed.id, failed.name)} />
      <div className="tools">
        <section className="tools__servers" aria-label="Models">
          <ul className="tools__list" role="list">
            {data.models.map((row) => (
              <ModelCard key={row.id} row={row} />
            ))}
            {check !== null && running && <CheckingCard check={check} now={now} />}
          </ul>
        </section>
        {form !== null && (
          <ModelForm key={form.key} seed={form} running={running} onStarted={() => setForm(null)} onCancel={() => setForm(null)} />
        )}
      </div>
    </div>
  );
}

/** What the last check came to, over the list, for a day after it ended. */
function CheckEnd({
  check,
  rows,
  now,
  onTryAgain,
}: {
  check: ModelCheck | null;
  rows: readonly ModelsRow[];
  now: number;
  onTryAgain(check: ModelCheck): void;
}) {
  if (check === null || check.state === "running" || check.endedAt === null) return null;
  if (now - Date.parse(check.endedAt) > CHECK_SAID_MS) return null;
  if (check.state === "passed") {
    // Taken off the list since: it is no longer on the Send sheet.
    if (!rows.some((row) => row.id === check.id)) return null;
    return (
      <p className="tool-form__done" role="status">
        {check.name} was added. It is on the Send sheet now.
      </p>
    );
  }
  return (
    <Notice
      action={
        <Button variant="tertiary" size="compact" onClick={() => onTryAgain(check)}>
          Try again
        </Button>
      }
    >
      {check.said === CHECK_LOST
        ? `${check.name} was not added: the check did not report back in time.`
        : `${check.name} was not added. ${check.said === null ? "The check failed." : `The check said: ${check.said}`}`}
    </Notice>
  );
}

/** The model being checked, at the end of the list, until the check ends. */
function CheckingCard({ check, now }: { check: ModelCheck; now: number }) {
  const id = useId();
  return (
    <li className="tool" aria-labelledby={`${id}-name`}>
      <div className="tool__head">
        <span className="tool__mark" aria-hidden="true">
          {(Array.from(check.name.trim())[0] ?? "?").toUpperCase()}
        </span>
        <div className="tool__title">
          <h3 className="tool__name" id={`${id}-name`}>
            {check.name}
          </h3>
          <p className="tool__sub">{check.id}</p>
        </div>
        <StatusMark tone="primary" label="Checking" pulse />
      </div>
      <p className="tool__line" role="status">
        Autopilot is checking that the Claude sign-in can use it. This takes about a minute.
      </p>
      <p className="caption">
        Started by {check.by} {formatAgo(check.startedAt, now)}
      </p>
    </li>
  );
}

function ModelCard({ row }: { row: ModelsRow }) {
  const id = useId();
  const [busy, setBusy] = useState<"default" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(what: "default" | "remove") {
    setBusy(what);
    setError(null);
    try {
      await (what === "default" ? makeDefaultModel(row.id) : removeModel(row.id));
      // The answer has every region read again: the list, and the pickers' frame.
      setBusy(null);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(null);
      setError(failureWords(cause));
    }
  }

  return (
    <li className="tool" aria-labelledby={`${id}-name`}>
      <div className="tool__head">
        <span className="tool__mark" aria-hidden="true">
          {(Array.from(row.name.trim())[0] ?? "?").toUpperCase()}
        </span>
        <div className="tool__title">
          <h3 className="tool__name" id={`${id}-name`}>
            {row.name}
          </h3>
          <p className="tool__sub">{row.id}</p>
        </div>
        {row.isDefault && <Chip>Default</Chip>}
      </div>
      <p className="tool__line">{fromWords(row)}</p>
      {error !== null && (
        <p className="tool__error" role="alert">
          {error}
        </p>
      )}
      {!row.isDefault && (
        <div className="tool__actions">
          <Button variant="secondary" size="compact" disabled={busy !== null} onClick={() => act("default")}>
            {busy === "default" ? "Making default" : "Make default"}
          </Button>
          {row.from === "added" && (
            <Button variant="tertiary" size="compact" disabled={busy !== null} onClick={() => act("remove")}>
              {busy === "remove" ? "Removing" : "Remove"}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * Adding a model: its id, as the lab writes it, and its name, which follows the id until the
 * person writes one of their own. Check and add starts the check.
 */
export function ModelForm({
  seed,
  running,
  onStarted,
  onCancel,
}: {
  seed: Pick<Seed, "id" | "name">;
  /** A check runs already: a second cannot start. */
  running: boolean;
  onStarted(): void;
  onCancel(): void;
}) {
  const ids = useId();
  const [id, setId] = useState(seed.id);
  // A name of the person's own: the name no longer follows the id. Try again's is theirs.
  const [name, setName] = useState(seed.name !== "" ? seed.name : suggestModelName(seed.id));
  const [own, setOwn] = useState(seed.name !== "" && seed.name !== suggestModelName(seed.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = { id: id.trim(), name: name.trim() };
  const wrongId = asked.id !== "" && !isModelId(asked.id);
  const ready = isModelId(asked.id) && isModelName(asked.name);

  const changeId = (value: string) => {
    setId(value);
    setError(null);
    if (!own) setName(value.trim() === "" ? "" : suggestModelName(value.trim()));
  };
  const changeName = (value: string) => {
    setName(value);
    setError(null);
    // Emptied, the name follows the id again.
    setOwn(value.trim() !== "");
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || running || !ready) return;
    setError(null);
    setBusy(true);
    try {
      await checkModel(asked);
      onStarted();
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(false);
      setError(failureWords(cause));
    }
  }

  return (
    <section className="tool-form" aria-labelledby={`${ids}-title`}>
      <h2 className="tool-form__title" id={`${ids}-title`}>
        Add a model
      </h2>
      <form className="tool-form__fields" onSubmit={submit} noValidate>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-id`}>
            Model ID
          </label>
          <input
            id={`${ids}-id`}
            aria-describedby={`${ids}-id-hint`}
            aria-invalid={wrongId || undefined}
            className="field__input"
            type="text"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            placeholder="claude-opus-5-7"
            value={id}
            onChange={(event) => changeId(event.target.value)}
          />
          <span className="field__hint" id={`${ids}-id-hint`}>
            {wrongId
              ? "This is not a model ID: letters, digits, dots, dashes, colons and slashes, with no spaces."
              : "As the lab writes it in its announcement, such as claude-opus-5-7."}
          </span>
        </div>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-name`}>
            Name
          </label>
          <input
            id={`${ids}-name`}
            aria-describedby={`${ids}-name-hint`}
            className="field__input"
            type="text"
            autoComplete="off"
            placeholder="Opus 5.7"
            value={name}
            onChange={(event) => changeName(event.target.value)}
          />
          <span className="field__hint" id={`${ids}-name-hint`}>
            What the Send sheet and the other pages call it.
          </span>
        </div>
        {running && <p className="caption">A check is running. Add another once it ends.</p>}
        {error !== null && (
          <p className="tool-form__error" role="alert">
            {error}
          </p>
        )}
        <div className="tool-form__actions">
          <Button variant="primary" type="submit" disabled={busy || running || !ready}>
            {busy ? "Starting the check" : "Check and add"}
          </Button>
          <Button variant="tertiary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </section>
  );
}

function ModelsIntro({
  at,
  failed,
  loading,
  reload,
  children,
}: {
  at: number | null;
  failed: boolean;
  loading: boolean;
  reload: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="settings__intro">
      <p className="settings__lead">
        The Claude models a ticket can be sent with. Add a new one by its ID on the day a lab releases it: Autopilot checks
        it first.
      </p>
      <div className="settings__meta">
        <DataAge at={at} failed={failed} />
        <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
        {children}
      </div>
    </div>
  );
}
