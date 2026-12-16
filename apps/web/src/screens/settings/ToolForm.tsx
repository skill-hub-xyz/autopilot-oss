import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { isFigmaApi } from "@autopilot/core/screens";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { McpServer, RepoKey, SaveToolRequest } from "../../api/types";
import { CountedText } from "../../components/CountedText";
import { Button } from "../../components/Button";
import { repoLabel } from "../../lib/labels";
import { saveTool, testTool } from "./api";

/** What the form holds. A token is kept here only until it is saved. */
export interface Draft {
  name: string;
  url: string;
  repos: RepoKey[];
  access: "read" | "write";
  token: string;
  dropToken: boolean;
}

/** What the form starts from: a new server, one to change, or one Autopilot suggests. */
export interface FormSeed {
  /** Changes each time the form starts again. */
  key: number;
  editing: McpServer | null;
  draft: Draft;
  /** The field to put the cursor in. */
  focus: "name" | "token" | null;
}

export const emptyDraft = (repos: readonly RepoKey[]): Draft => ({
  name: "",
  url: "",
  repos: [...repos],
  access: "read",
  token: "",
  dropToken: false,
});

/** The form for a server as it is kept: every repository ticked when it is for all of them. */
export const draftOf = (server: McpServer, repos: readonly RepoKey[]): Draft => ({
  name: server.name,
  url: server.url,
  repos: server.repos.length === 0 ? [...repos] : [...server.repos],
  access: server.access,
  token: "",
  dropToken: false,
});

const originOf = (address: string): string | null => {
  try {
    return new URL(address.trim()).origin;
  } catch {
    return null;
  }
};

/** The most the address and the token take, in characters: a longer paste is kept and refused, never cut (CountedText). */
const URL_MAX = 500;
const TOKEN_MAX = 3_000;

/** What is wrong with the form, in the person's words. Null: nothing the screen can tell. */
export function problemWith(draft: Draft): string | null {
  if (draft.name.trim() === "") return "Give the server a name.";
  if (!/^https:\/\/\S+$/i.test(draft.url.trim())) return "The address must start with https:// and have no spaces.";
  if (draft.url.trim().length > URL_MAX) return `The address has at most ${URL_MAX} characters.`;
  if (draft.token.length > TOKEN_MAX) return "That is too long to be the server's token.";
  if (draft.repos.length === 0) return "Choose at least one repository.";
  if (draft.token !== "" && !/^[\x21-\x7e]+$/.test(draft.token)) {
    return "Paste the token alone: no spaces, and without the word Bearer.";
  }
  return null;
}

/** The request for a draft. Every repository ticked means all of them, now and later. */
export function requestOf(draft: Draft, editing: McpServer | null, repos: readonly RepoKey[]): SaveToolRequest {
  const chosen = repos.filter((key) => draft.repos.includes(key));
  return {
    ...(editing ? { id: editing.id } : {}),
    name: draft.name.trim(),
    url: draft.url.trim(),
    repos: chosen.length === repos.length ? [] : chosen,
    access: draft.access,
    ...(draft.token !== "" && !draft.dropToken ? { token: draft.token } : {}),
    ...(draft.dropToken ? { dropToken: true } : {}),
  };
}

export function ToolForm({
  seed,
  repos,
  canKeepTokens,
  full,
  done,
  onSaved,
  onFinished,
  onCancel,
}: {
  seed: FormSeed;
  repos: readonly { key: RepoKey; name: string }[];
  canKeepTokens: boolean;
  /** There are as many servers as there can be: a new one cannot be added. */
  full: boolean;
  /** What the last save came to, said once the form has started again. */
  done: string | null;
  onSaved(server: McpServer): void;
  /** The save and the test are over. `runId` is null when the test did not start. */
  onFinished(server: McpServer, runId: string | null, said: string): void;
  onCancel(): void;
}) {
  const { editing } = seed;
  const [draft, setDraft] = useState<Draft>(seed.draft);
  const [busy, setBusy] = useState<"saving" | "starting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const tokenField = useRef<HTMLInputElement>(null);
  const ids = useId();
  const keys = repos.map((repo) => repo.key);

  useEffect(() => {
    if (seed.focus === "name") nameField.current?.focus();
    if (seed.focus === "token") (tokenField.current?.disabled ? nameField : tokenField).current?.focus();
  }, [seed.focus]);

  const change = (part: Partial<Draft>) => setDraft((now) => ({ ...now, ...part }));
  const toggleRepo = (key: RepoKey, on: boolean) =>
    setDraft((now) => ({ ...now, repos: on ? [...new Set([...now.repos, key])] : now.repos.filter((one) => one !== key) }));

  const adding = editing === null;
  const blocked = adding && full;
  const keptToken = editing?.hasToken === true;
  // Secrets Manager could not be read: a token may be kept, or not.
  const maybeToken = editing?.hasToken === null;
  const movedOrigin = editing !== null && originOf(draft.url) !== null && originOf(draft.url) !== originOf(editing.url);
  const tokenNote = !canKeepTokens
    ? "Tokens cannot be kept yet: Autopilot has no secret for them."
    : (keptToken || maybeToken) && movedOrigin && draft.token === "" && !draft.dropToken
      ? "A new host does not get the kept token: it is forgotten unless you give one here."
      : maybeToken
        ? "Whether a token is kept is unknown: the secret could not be read. Autopilot never shows a token again."
        : isFigmaApi(draft.url)
          ? "A Figma personal access token with File content read-only. Make one in Figma under Settings, Security. Autopilot never shows it again."
          : "Autopilot never shows it again.";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy !== null || blocked) return;
    const wrong = problemWith(draft);
    if (wrong !== null) {
      setError(wrong);
      return;
    }
    setError(null);
    setBusy("saving");
    let server: McpServer;
    try {
      server = (await saveTool(requestOf(draft, editing, keys))).server;
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setBusy(null);
      setError(failureWords(cause));
      return;
    }
    // The token has done its job: it is not kept in the page a moment longer.
    setDraft((now) => ({ ...now, token: "" }));
    onSaved(server);
    setBusy("starting");
    try {
      const { runId } = await testTool(server.id);
      onFinished(server, runId, `${server.name} is saved. A worker is testing it now.`);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      onFinished(server, null, `${server.name} is saved, but the test did not start. ${failureWords(cause)}`);
    }
  }

  const heading = adding ? "Add an MCP server" : `Edit ${editing.name}`;
  return (
    <section className="tool-form" aria-labelledby={`${ids}-title`}>
      <h2 className="tool-form__title" id={`${ids}-title`}>
        {heading}
      </h2>
      {done !== null && (
        <p className="tool-form__done" role="status">
          {done}
        </p>
      )}
      <form className="tool-form__fields" onSubmit={submit} noValidate>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-name`}>
            Name
          </label>
          <input
            ref={nameField}
            id={`${ids}-name`}
            className="field__input"
            value={draft.name}
            maxLength={40}
            placeholder="Sentry"
            autoComplete="off"
            onChange={(event) => change({ name: event.target.value })}
          />
        </div>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-url`}>
            Server URL
          </label>
          <CountedText
            line
            id={`${ids}-url`}
            aria-describedby={`${ids}-url-hint`}
            className="field__input"
            type="url"
            inputMode="url"
            value={draft.url}
            max={URL_MAX}
            placeholder="https://…/mcp"
            autoComplete="off"
            spellCheck={false}
            onText={(url) => change({ url })}
          />
          <span className="field__hint" id={`${ids}-url-hint`}>
            Its remote address. A command is not offered: no MCP server runs inside a worker.
          </span>
        </div>
        <fieldset className="field">
          <legend className="field__label">Repos that may use it</legend>
          {repos.map((repo) => (
            <label key={repo.key} className="choice">
              <input
                type="checkbox"
                checked={draft.repos.includes(repo.key)}
                onChange={(event) => toggleRepo(repo.key, event.target.checked)}
              />
              <span>{repoLabel(repo.key)}</span>
              <span className="choice__note">{repo.name}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="field">
          <legend className="field__label">Access</legend>
          <label className="choice">
            <input
              type="radio"
              name={`${ids}-access`}
              checked={draft.access === "read"}
              onChange={() => change({ access: "read" })}
            />
            <span>Read-only</span>
          </label>
          <label className="choice">
            <input
              type="radio"
              name={`${ids}-access`}
              checked={draft.access === "write"}
              onChange={() => change({ access: "write" })}
            />
            <span>Read and write</span>
          </label>
          <span className="field__hint">
            {draft.access === "read"
              ? "Claude gets only the tools the server marks read-only. The mark is the server's own claim."
              : "Claude gets every tool the server offers, including ones that change things."}
          </span>
        </fieldset>
        <div className="field">
          <label className="field__label" htmlFor={`${ids}-token`}>
            Token
          </label>
          <CountedText
            line
            ref={tokenField}
            id={`${ids}-token`}
            aria-describedby={`${ids}-token-hint`}
            className="field__input"
            type="password"
            value={draft.token}
            max={TOKEN_MAX}
            placeholder={
              keptToken ? "Kept. Leave empty to keep it" : maybeToken ? "Leave empty to keep any kept token" : "Kept encrypted"
            }
            autoComplete="off"
            spellCheck={false}
            disabled={!canKeepTokens || draft.dropToken}
            onText={(token) => change({ token })}
          />
          <span className="field__hint" id={`${ids}-token-hint`}>
            {tokenNote}
          </span>
        </div>
        {(keptToken || maybeToken) && (
          <label className="choice">
            <input
              type="checkbox"
              checked={draft.dropToken}
              onChange={(event) => change({ dropToken: event.target.checked, token: "" })}
            />
            <span>{keptToken ? "Forget the kept token" : "Forget any kept token"}</span>
          </label>
        )}
        {blocked && (
          <p className="tool-form__error" role="alert">
            There are as many servers as there can be. Remove one first.
          </p>
        )}
        {error !== null && (
          <p className="tool-form__error" role="alert">
            {error}
          </p>
        )}
        <div className="tool-form__actions">
          <Button variant="primary" type="submit" disabled={busy !== null || blocked}>
            {busy === "saving" ? "Saving" : busy === "starting" ? "Starting the test" : "Save and test in a worker"}
          </Button>
          {!adding && (
            <Button variant="tertiary" disabled={busy !== null} onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
        <p className="caption">
          The test starts a real worker task, because many servers expect a browser login and fail when headless.
        </p>
      </form>
    </section>
  );
}
