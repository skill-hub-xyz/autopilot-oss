import { useId, useState, type FormEvent, type ReactNode } from "react";
import { REPO_KINDS, checkRepository, repoWord, type RepoKind } from "@autopilot/core/screens";
import { ApiError, SignedOutError } from "../../api/client";
import { failureWords, useResource, useResourceCache } from "../../api/resource";
import type { RepositoriesData, RepoTarget, ShellRepo } from "../../api/types";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, InboxIcon, PlusIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { formatAgo, plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useShell } from "../../shell/useShell";
import { REPOSITORIES_KEY, getRepositories, saveRepositories } from "./api";

/** What sort of code a repository holds, as the form and the cards say it. */
const KIND_WORD: Record<RepoKind, string> = {
  backend: "Backend",
  mobile: "Mobile app",
  web: "Web app",
  other: "Other",
};

const KIND_NOTE: Record<RepoKind, string> = {
  backend: "Releases and Environments show its deploys",
  mobile: "A run cannot open the app",
  web: "A run sees its pages in a browser",
  other: "",
};

type Runner = "none" | "jest" | "go";

/** What the form holds, as typed. */
interface Draft {
  full: string;
  key: string;
  kind: RepoKind;
  prefix: string;
  what: string;
  runner: Runner;
  command: string;
  install: string;
  flags: string;
  minutes: string;
  migrations: string;
  protectedPaths: string;
}

const EMPTY: Draft = {
  full: "",
  key: "",
  kind: "backend",
  prefix: "",
  what: "",
  runner: "none",
  command: "",
  install: "",
  flags: "",
  minutes: "15",
  migrations: "",
  protectedPaths: "",
};

function draftOf(repo: RepoTarget): Draft {
  const tests = repo.tests;
  return {
    full: `${repo.owner}/${repo.name}`,
    key: repo.key,
    kind: repo.kind,
    prefix: repo.prefix ?? "",
    what: repo.what,
    runner: tests?.runner ?? "none",
    command: tests?.runner === "jest" ? tests.command : "",
    install: tests?.runner === "jest" ? tests.install : "",
    flags: tests?.runner === "go" ? tests.flags : "",
    minutes: tests ? String(tests.minutes) : "15",
    migrations: tests?.database?.migrations ?? "",
    protectedPaths: repo.protected.join("\n"),
  };
}

/** The repository a draft asks for, as the server checks it, or the words for what is wrong. */
function repoOf(draft: Draft): RepoTarget | string {
  const [owner = "", name = "", ...more] = draft.full.trim().replace(/^https:\/\/github\.com\//, "").split("/");
  if (more.length > 0) return "Name the repository as owner/name, as GitHub writes it.";
  const minutes = /^\d+$/.test(draft.minutes.trim()) ? Number(draft.minutes.trim()) : Number.NaN;
  const database = draft.migrations.trim() === "" ? {} : { database: { migrations: draft.migrations.trim() } };
  const tests =
    draft.runner === "jest"
      ? { runner: "jest", command: draft.command, install: draft.install, minutes, ...database }
      : draft.runner === "go"
        ? { runner: "go", flags: draft.flags, minutes, ...database }
        : undefined;
  const checked = checkRepository({
    owner,
    name,
    key: draft.key,
    kind: draft.kind,
    prefix: draft.prefix,
    what: draft.what,
    tests,
    protected: draft.protectedPaths.split("\n"),
  });
  return checked;
}

/** The whole suite's command, as a person would type it. */
function testsLine(repo: RepoTarget): string {
  const tests = repo.tests;
  if (!tests) return "Tests: not run by Autopilot";
  const command = tests.runner === "jest" ? tests.command : `go test ${tests.flags}`.trim();
  return `Tests: ${command} · up to ${plural(tests.minutes, "minute")}${tests.database ? " · with Postgres" : ""}`;
}

const asShell = (repo: RepoTarget): ShellRepo => ({
  key: repo.key,
  repo: `${repo.owner}/${repo.name}`,
  name: repo.name,
  kind: repo.kind,
  prefix: repo.prefix,
});

/**
 * Settings, Repositories: the repositories Autopilot works on. Each has a short name the pages
 * show, what sort of code it holds, its title prefix if any, a few words for the planning agent,
 * how its whole test suite runs, and the paths a run must never change.
 */
export function Repositories() {
  const now = useNow();
  const { data, at, loading, error, reload } = useResource(REPOSITORIES_KEY, getRepositories);
  const shell = useShell();
  const cache = useResourceCache();
  // What a save here answered, until a newer read says so too.
  const [saved, setSaved] = useState<{ data: RepositoriesData; at: number } | null>(null);
  const [form, setForm] = useState<{ key: number; editing: number | null; draft: Draft } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const shown = saved !== null && (at === null || at < saved.at) ? saved.data : data;

  const keep = (answer: RepositoriesData, said: string) => {
    const time = Date.now();
    setSaved({ data: answer, at: time });
    setDone(said);
    cache?.put(REPOSITORIES_KEY, answer, time);
    // Every page names the repositories from the frame's data: they go by the new list at once.
    if (shell.data) cache?.put("/api/shell", { ...shell.data, repos: answer.repositories.map(asShell) }, time);
  };
  // A save over a list someone changed since: the page reads theirs, and the person makes the
  // change again over it.
  const saveOver = async (next: RepoTarget[], revision: string | null): Promise<RepositoriesData> => {
    try {
      return await saveRepositories(next, revision);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setSaved(null);
        reload();
      }
      throw cause;
    }
  };
  const open = (editing: number | null, draft: Draft) => {
    setDone(null);
    setForm({ key: (form?.key ?? 0) + 1, editing, draft });
  };

  if (shown === null) {
    return (
      <div className="settings__section">
        <ReposIntro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <ul className="tools__list" role="list" aria-busy="true" aria-label="Reading the repositories">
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
                detail={`The repositories could not be read. ${error}`}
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

  const list = shown.repositories;
  const editing = form?.editing ?? null;
  return (
    <div className="settings__section">
      <ReposIntro at={shown.generatedAt} failed={error !== null} loading={loading} reload={reload}>
        {/* With none yet, the empty card holds the one Add repository. */}
        {shown.canSave && list.length > 0 && (
          <Button variant="secondary" icon={<PlusIcon />} onClick={() => open(null, EMPTY)}>
            Add repository
          </Button>
        )}
      </ReposIntro>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing what was read {formatAgo(shown.generatedAt, now)}.
        </Notice>
      )}
      {done !== null && (
        <p className="tool-form__done" role="status">
          {done}
        </p>
      )}
      <div className="tools">
        <section className="tools__servers" aria-label="Repositories">
          {list.length === 0 ? (
            <div className="card">
              <div className="card__body">
                <EmptyState
                  icon={<InboxIcon />}
                  line="No repositories yet"
                  detail="Autopilot works on none until you add one. Add each repository its GitHub App is installed on."
                  action={
                    shown.canSave && form === null ? (
                      <Button variant="secondary" icon={<PlusIcon />} onClick={() => open(null, EMPTY)}>
                        Add repository
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            </div>
          ) : (
            <ul className="tools__list" role="list">
              {list.map((repo, index) => (
                <RepoCard
                  key={`${repo.owner}/${repo.name}`}
                  repo={repo}
                  editing={editing === index}
                  canSave={shown.canSave}
                  onEdit={() => open(index, draftOf(repo))}
                  onRemove={async () => {
                    const answer = await saveOver(
                      list.filter((_, at) => at !== index),
                      shown.revision,
                    );
                    if (editing === index) setForm(null);
                    keep(answer, `Removed ${repo.owner}/${repo.name}. Runs going there now go on; no new one starts.`);
                  }}
                />
              ))}
            </ul>
          )}
          {shown.seeded ? (
            <p className="caption repos__caption">
              Set from this install's own list when repositories became a setting. Nobody has changed it here yet.
            </p>
          ) : shown.changedBy !== null && shown.changedAt !== null ? (
            <p className="caption repos__caption">
              Last changed by {shown.changedBy} {formatAgo(shown.changedAt, now)}.
            </p>
          ) : null}
        </section>
        {!shown.canSave ? (
          <section className="tool-form" aria-label="Adding a repository">
            <p className="tool-form__error">Repositories cannot be saved yet: Autopilot has no bucket to keep them in.</p>
          </section>
        ) : form !== null ? (
          <RepoForm
            key={form.key}
            start={form.draft}
            editing={form.editing !== null}
            onSave={async (repo) => {
              const next =
                form.editing === null ? [...list, repo] : list.map((one, at) => (at === form.editing ? repo : one));
              const answer = await saveOver(next, shown.revision);
              setForm(null);
              keep(
                answer,
                form.editing === null
                  ? `Added ${repo.owner}/${repo.name}. Tickets can start there now.`
                  : `Saved ${repo.owner}/${repo.name}. Runs that start from now go by it.`,
              );
            }}
            onCancel={() => setForm(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

function RepoCard({
  repo,
  editing,
  canSave,
  onEdit,
  onRemove,
}: {
  repo: RepoTarget;
  editing: boolean;
  canSave: boolean;
  onEdit(): void;
  onRemove(): Promise<void>;
}) {
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const full = `${repo.owner}/${repo.name}`;

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await onRemove();
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(`${full} was not removed. ${failureWords(cause)}`);
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <li className="tool" aria-labelledby={`${id}-name`} data-editing={editing ? "" : undefined}>
      <div className="tool__head">
        <span className="tool__mark" aria-hidden="true">
          {repoWord(repo.key).charAt(0)}
        </span>
        <div className="tool__title">
          <h3 className="tool__name" id={`${id}-name`}>
            {full}
          </h3>
          <p className="tool__sub">
            {KIND_WORD[repo.kind]} · shown as {repoWord(repo.key)} · {repo.prefix ? `titles start with ${repo.prefix}` : "no title prefix"}
          </p>
        </div>
      </div>
      <p className="tool__line">{repo.what}</p>
      <p className="tool__line">{testsLine(repo)}</p>
      {repo.protected.length === 0 ? (
        <p className="tool__line">No protected paths of its own</p>
      ) : (
        <details className="tool__tools">
          <summary>{`${plural(repo.protected.length, "protected path")} a run never changes`}</summary>
          <ul className="tool__names" role="list">
            {repo.protected.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {error !== null && (
        <p className="tool__error" role="alert">
          {error}
        </p>
      )}
      {confirming ? (
        <div className="tool__confirm" role="group" aria-label={`Remove ${full}`}>
          <p className="tool__line">Remove {full}? Autopilot starts no new run there. Its pull requests stay on GitHub.</p>
          <div className="tool__actions">
            <Button variant="destructive" size="compact" disabled={busy} onClick={remove}>
              {busy ? "Removing" : "Remove"}
            </Button>
            <Button variant="tertiary" size="compact" disabled={busy} onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        canSave && (
          <div className="tool__actions">
            <Button variant="secondary" size="compact" onClick={onEdit}>
              Edit
            </Button>
            <Button variant="tertiary" size="compact" onClick={() => setConfirming(true)}>
              Remove
            </Button>
          </div>
        )
      )}
    </li>
  );
}

function RepoForm({
  start,
  editing,
  onSave,
  onCancel,
}: {
  start: Draft;
  editing: boolean;
  onSave(repo: RepoTarget): Promise<void>;
  onCancel(): void;
}) {
  const ids = useId();
  const [draft, setDraft] = useState<Draft>(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (part: Partial<Draft>) => setDraft((before) => ({ ...before, ...part }));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const repo = repoOf(draft);
    if (typeof repo === "string") {
      setError(repo);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onSave(repo);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(false);
      setError(failureWords(cause));
    }
  }

  const text = (key: keyof Draft, label: string, hint: ReactNode, placeholder = "") => (
    <div className="field">
      <label className="field__label" htmlFor={`${ids}-${key}`}>
        {label}
      </label>
      <input
        id={`${ids}-${key}`}
        aria-describedby={hint ? `${ids}-${key}-hint` : undefined}
        className="field__input"
        type="text"
        spellCheck={false}
        autoComplete="off"
        placeholder={placeholder}
        value={draft[key]}
        onChange={(event) => change({ [key]: event.target.value })}
      />
      {hint && (
        <span className="field__hint" id={`${ids}-${key}-hint`}>
          {hint}
        </span>
      )}
    </div>
  );

  return (
    <section className="tool-form" aria-labelledby={`${ids}-title`}>
      <h2 className="tool-form__title" id={`${ids}-title`}>
        {editing ? "Change repository" : "Add repository"}
      </h2>
      <form className="tool-form__fields" onSubmit={submit} noValidate>
        {text("full", "Repository", "As GitHub writes it. Autopilot's GitHub App must be installed on it.", "owner/name")}
        {text("key", "Short name", "What the pages call it: small letters, digits and dashes.", "api")}
        <fieldset className="field">
          <legend className="field__label">What it holds</legend>
          {REPO_KINDS.map((kind) => (
            <label key={kind} className="choice">
              <input type="radio" name={`${ids}-kind`} checked={draft.kind === kind} onChange={() => change({ kind })} />
              <span>{KIND_WORD[kind]}</span>
              {KIND_NOTE[kind] && <span className="choice__note">{KIND_NOTE[kind]}</span>}
            </label>
          ))}
        </fieldset>
        {text("prefix", "Title prefix, if any", "A ticket whose title starts with it goes to this repository. Without one, a plan picks.", "[API]")}
        {text("what", "In a few words", "What the repository check is told lives there.", "the API and the services behind the apps")}
        <fieldset className="field">
          <legend className="field__label">Its tests</legend>
          {(
            [
              ["none", "Autopilot does not run them"],
              ["jest", "An npm script, with Jest"],
              ["go", "Go"],
            ] as const
          ).map(([runner, label]) => (
            <label key={runner} className="choice">
              <input type="radio" name={`${ids}-runner`} checked={draft.runner === runner} onChange={() => change({ runner })} />
              <span>{label}</span>
            </label>
          ))}
          <span className="field__hint">The whole suite runs before each pull request, and what the change broke goes back to Claude.</span>
        </fieldset>
        {draft.runner === "jest" && (
          <>
            {text("command", "Test command", null, "npm test")}
            {text("install", "Install command", null, "npm ci")}
          </>
        )}
        {draft.runner === "go" && text("flags", "go test flags", "Run over every module of the workspace.", "-p 2")}
        {draft.runner !== "none" && (
          <>
            {text("minutes", "Minutes it may take", "The install and the database included.")}
            {text("migrations", "Postgres migrations, if its tests need a database", "A folder of *.up.sql files, applied in order.", "db/migrations")}
          </>
        )}
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-protected`}>
            Protected paths
          </label>
          <textarea
            id={`${ids}-protected`}
            aria-describedby={`${ids}-protected-hint`}
            className="field__input field__input--lines"
            rows={4}
            spellCheck={false}
            placeholder={"deploy/**\nDockerfile"}
            value={draft.protectedPaths}
            onChange={(event) => change({ protectedPaths: event.target.value })}
          />
          <span className="field__hint" id={`${ids}-protected-hint`}>
            One to a line. A run that changes one stops before a pull request. CI workflows and agent guides are protected
            everywhere already.
          </span>
        </div>
        {error !== null && (
          <p className="tool-form__error" role="alert">
            {error}
          </p>
        )}
        <div className="tool-form__actions">
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? "Saving" : editing ? "Save" : "Add"}
          </Button>
          <Button variant="tertiary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </section>
  );
}

function ReposIntro({
  at,
  failed,
  loading,
  reload,
  children,
}: {
  at: string | null;
  failed: boolean;
  loading: boolean;
  reload: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="settings__intro">
      <p className="settings__lead">
        The repositories Autopilot works on. A ticket without a title prefix gets a quick check that finds which of
        them it needs. A prefix is an optional shortcut that pins a ticket to one.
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
