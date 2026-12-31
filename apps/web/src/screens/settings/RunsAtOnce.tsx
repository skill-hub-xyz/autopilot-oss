import { useId, useState, type FormEvent } from "react";
import { RUNS_AT_ONCE_MAX } from "@autopilot/core/screens";
import { SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type { RunsAtOnceData } from "../../api/types";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useShell } from "../../shell/useShell";
import { RUNS_AT_ONCE_KEY, getRunsAtOnce, saveRunsAtOnce } from "./api";

/** What the form holds: no limit, or the number as typed. */
interface Draft {
  limited: boolean;
  count: string;
}

const draftOf = (limit: number | null): Draft => ({ limited: limit !== null, count: limit === null ? "" : String(limit) });

/**
 * The limit a draft asks for, or the words for what is wrong with it. A whole number, as the
 * server takes it: "2.5", "1e1" and "0" are not.
 */
function limitOf(draft: Draft): { limit: number | null } | { wrong: string } {
  if (!draft.limited) return { limit: null };
  const count = draft.count.trim();
  const limit = /^\d+$/.test(count) ? Number(count) : Number.NaN;
  return limit >= 1 && limit <= RUNS_AT_ONCE_MAX
    ? { limit }
    : { wrong: `Say a whole number from 1 to ${RUNS_AT_ONCE_MAX}, or choose No limit.` };
}

/** What a save came to, in the person's words. */
const savedWords = (limit: number | null): string =>
  limit === null
    ? "Saved. From the next start, nothing limits how many runs go at once."
    : `Saved. From the next start, at most ${limit} ${limit === 1 ? "run goes" : "runs go"} at once.`;

/**
 * How many runs may go at once: no limit, which is the default, or a whole number. A ticket's
 * run, a draft, a Codex review, an explanation of a fix and a tool test each take one worker
 * task, and each counts.
 */
export function RunsAtOnce() {
  const { data, at, loading, error, reload } = useResource(RUNS_AT_ONCE_KEY, getRunsAtOnce);
  const shell = useShell();
  const cache = useResourceCache();
  // What a save here answered, until a newer read says so too.
  const [saved, setSaved] = useState<{ data: RunsAtOnceData; at: number } | null>(null);
  // What the last save came to. Kept here: the form starts again from the setting a save keeps.
  const [done, setDone] = useState<string | null>(null);
  const shown = saved !== null && (at === null || at < saved.at) ? saved.data : data;

  const keep = (answer: RunsAtOnceData) => {
    const now = Date.now();
    setSaved({ data: answer, at: now });
    setDone(savedWords(answer.limit));
    cache?.put(RUNS_AT_ONCE_KEY, answer, now);
    // The frame's meter, the Send sheet and New task go by the new limit at once.
    const slots = shell.data?.slots ?? null;
    if (shell.data && slots !== null) cache?.put("/api/shell", { ...shell.data, slots: { ...slots, total: answer.limit } }, now);
  };

  if (shown === null) {
    return (
      <div className="settings__section">
        <RunsIntro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <div className="runs-form" aria-busy="true" aria-label="Reading the setting">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line="The request failed"
                detail={`How many runs may go at once could not be read. ${error}`}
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
      <RunsIntro at={shown.generatedAt} failed={error !== null} loading={loading} reload={reload} />
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing the setting as it was read.
        </Notice>
      )}
      {/* A save, here or by another person, starts the form again from what is kept now. */}
      <RunsForm
        key={`${shown.limit ?? "none"} ${shown.changedAt ?? ""}`}
        kept={shown}
        done={done}
        onEdit={() => setDone(null)}
        onSaved={keep}
      />
    </div>
  );
}

function RunsForm({
  kept,
  done,
  onEdit,
  onSaved,
}: {
  kept: RunsAtOnceData;
  /** What the last save came to, said until the form is changed. */
  done: string | null;
  onEdit(): void;
  onSaved(answer: RunsAtOnceData): void;
}) {
  const now = useNow();
  const ids = useId();
  const [draft, setDraft] = useState<Draft>(() => draftOf(kept.limit));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = (part: Partial<Draft>) => {
    setDraft((before) => ({ ...before, ...part }));
    onEdit();
  };
  const asked = limitOf(draft);
  const unchanged = "limit" in asked && asked.limit === kept.limit;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !kept.canSave) return;
    if ("wrong" in asked) {
      setError(asked.wrong);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const answer = await saveRunsAtOnce(asked.limit);
      setBusy(false);
      onSaved(answer);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(false);
      setError(failureWords(cause));
    }
  }

  const changed =
    kept.changedBy !== null && kept.changedAt !== null
      ? `Last changed by ${kept.changedBy} ${formatAgo(kept.changedAt, now)}.`
      : "Nobody has changed it, so there is no limit.";
  return (
    <section className="runs-form" aria-labelledby={`${ids}-title`}>
      <h2 className="runs-form__title" id={`${ids}-title`}>
        Runs at once
      </h2>
      {done !== null && (
        <p className="runs-form__done" role="status">
          {done}
        </p>
      )}
      <form className="runs-form__fields" onSubmit={submit} noValidate>
        <fieldset className="field" disabled={!kept.canSave}>
          <legend className="visually-hidden">How many runs may go at once</legend>
          <label className="choice">
            <input
              type="radio"
              name={`${ids}-limit`}
              checked={!draft.limited}
              onChange={() => change({ limited: false })}
            />
            <span>No limit</span>
            <span className="choice__note">The default</span>
          </label>
          <label className="choice">
            <input
              type="radio"
              name={`${ids}-limit`}
              checked={draft.limited}
              onChange={() => change({ limited: true })}
            />
            <span>A limit</span>
          </label>
          <div className="field runs-form__count">
            <label className="field__label" htmlFor={`${ids}-count`}>
              Most runs at once
            </label>
            <input
              id={`${ids}-count`}
              aria-describedby={`${ids}-count-hint`}
              className="field__input"
              type="number"
              inputMode="numeric"
              min={1}
              max={RUNS_AT_ONCE_MAX}
              step={1}
              value={draft.count}
              disabled={!draft.limited}
              onChange={(event) => change({ count: event.target.value })}
            />
            <span className="field__hint" id={`${ids}-count-hint`}>
              A whole number from 1 to {RUNS_AT_ONCE_MAX}. A run that would go past it does not start, and Autopilot
              says why. Runs that start in the same moment can pass it by a few.
            </span>
          </div>
        </fieldset>
        {!kept.canSave && (
          <p className="runs-form__error" role="alert">
            Runs at once cannot be saved yet: Autopilot has no bucket to keep it in. Nothing limits the runs.
          </p>
        )}
        {error !== null && (
          <p className="runs-form__error" role="alert">
            {error}
          </p>
        )}
        <div className="runs-form__actions">
          <Button variant="primary" type="submit" disabled={busy || !kept.canSave || unchanged}>
            {busy ? "Saving" : "Save"}
          </Button>
        </div>
        <p className="caption">{changed} A save holds from the next run that starts. Runs going now go on.</p>
      </form>
    </section>
  );
}

function RunsIntro({
  at,
  failed,
  loading,
  reload,
}: {
  at: string | null;
  failed: boolean;
  loading: boolean;
  reload: () => void;
}) {
  return (
    <div className="settings__intro">
      <p className="settings__lead">
        How many runs Autopilot lets go at once, and what a run may go on with without waiting for a person. A ticket's
        run, a draft, a Codex review, an explanation of a fix and a tool test each take one worker task, and each counts.
      </p>
      <div className="settings__meta">
        <DataAge at={at} failed={failed} />
        <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </div>
    </div>
  );
}
