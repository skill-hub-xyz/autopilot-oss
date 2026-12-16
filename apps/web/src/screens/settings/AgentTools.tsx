import { useEffect, useState, type ReactNode } from "react";
import { DEFAULT_REFRESH_MS, useResource } from "../../api/resource";
import type { McpServer, RepoKey, SuggestedServer } from "../../api/types";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, InboxIcon, PlusIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { TOOLS_KEY, getTools } from "./api";
import { addPending, stillPending, withPending, type Pending } from "./pending";
import { ServerCard, SuggestedCard } from "./ServerCard";
import { ToolForm, draftOf, emptyDraft, type FormSeed } from "./ToolForm";

/** How often the list is read while a worker is testing a server. */
export const TESTING_REFRESH_MS = 5_000;

const SKELETON_CARDS = 2;

/** The MCP servers Claude may use in a run: each one's repositories, access and last test. */
export function AgentTools() {
  const now = useNow();
  const [fast, setFast] = useState(false);
  const { data, loading, error, reload } = useResource(TOOLS_KEY, getTools, {
    refreshMs: fast ? TESTING_REFRESH_MS : DEFAULT_REFRESH_MS,
  });
  const [pending, setPending] = useState<Pending[]>([]);
  const [seed, setSeed] = useState<FormSeed | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const keys: RepoKey[] = data?.repos.map((repo) => repo.key) ?? [];
  const live = stillPending(pending, data?.servers ?? null, Date.now());
  const servers = data ? withPending(data.servers, live) : [];
  const testing = servers.some((server) => server.test?.state === "running");

  useEffect(() => setFast(testing), [testing]);
  useEffect(() => {
    if (live.length !== pending.length) setPending(live);
  }, [live, pending.length]);

  const note = (change: Pending) => setPending((now) => addPending(now, change));
  const formSeed: FormSeed = seed ?? { key: 0, editing: null, draft: emptyDraft(keys), focus: null };
  const startForm = (editing: McpServer | null, draft = emptyDraft(keys), focus: FormSeed["focus"] = "name") => {
    setDone(null);
    setSeed({ key: formSeed.key + 1, editing, draft, focus });
  };
  const connect = (suggestion: SuggestedServer) =>
    startForm(
      null,
      { ...emptyDraft(keys), name: suggestion.name, url: suggestion.url, repos: [...suggestion.repos] },
      "token",
    );

  if (data === null) {
    return (
      <div className="settings__section">
        <ToolsIntro at={null} failed={error !== null} loading={loading} reload={reload} />
        {error === null ? (
          <ul className="tools__list" role="list" aria-busy="true" aria-label="Reading the MCP servers">
            {Array.from({ length: SKELETON_CARDS }, (_, i) => (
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
                detail={`The MCP servers could not be read. ${error}`}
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

  const full = data.servers.length >= data.max;
  const editingId = formSeed.editing?.id ?? null;
  return (
    <div className="settings__section">
      <ToolsIntro at={data.generatedAt} failed={error !== null} loading={loading} reload={reload}>
        {data.canSave && (
          <Button variant="secondary" icon={<PlusIcon />} disabled={full} onClick={() => startForm(null)}>
            Add MCP server
          </Button>
        )}
      </ToolsIntro>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing what was read {formatAgo(data.generatedAt, now)}.
        </Notice>
      )}
      <div className="tools">
        <section className="tools__servers" aria-label="Servers">
          {servers.length === 0 && data.suggested.length === 0 ? (
            <div className="card">
              <div className="card__body">
                <EmptyState
                  icon={<InboxIcon />}
                  line="No MCP servers yet"
                  detail="Runs use the repositories and the ticket alone. Add a server to give Claude more context."
                />
              </div>
            </div>
          ) : (
            <ul className="tools__list" role="list">
              {servers.map((server) => (
                <ServerCard
                  key={server.id}
                  server={server}
                  now={now}
                  editing={server.id === editingId}
                  onEdit={() => startForm(server, draftOf(server, keys))}
                  onTestStarted={(runId) => note({ kind: "testing", id: server.id, runId, at: Date.now() })}
                  onRemoved={() => {
                    note({ kind: "removed", id: server.id, at: Date.now() });
                    if (server.id === editingId) startForm(null, emptyDraft(keys), null);
                    reload();
                  }}
                />
              ))}
              {data.suggested.map((suggestion) => (
                <SuggestedCard
                  key={suggestion.key}
                  suggestion={suggestion}
                  canConnect={data.canSave && !full}
                  onConnect={() => connect(suggestion)}
                />
              ))}
            </ul>
          )}
        </section>
        {data.canSave ? (
          <ToolForm
            key={formSeed.key}
            seed={formSeed}
            repos={data.repos}
            canKeepTokens={data.canKeepTokens}
            full={full}
            done={done}
            onSaved={(server) => note({ kind: "saved", server, at: Date.now() })}
            onFinished={(server, runId, said) => {
              if (runId !== null) note({ kind: "testing", id: server.id, runId, at: Date.now() });
              setSeed({ key: formSeed.key + 1, editing: null, draft: emptyDraft(keys), focus: null });
              setDone(said);
              reload();
            }}
            onCancel={() => startForm(null, emptyDraft(keys), null)}
          />
        ) : (
          <section className="tool-form" aria-label="Adding a server">
            <p className="tool-form__error">
              MCP servers cannot be saved yet: Autopilot has no bucket to keep them in.
            </p>
          </section>
        )}
      </div>
    </div>
  );
}

function ToolsIntro({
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
        MCP servers Claude can use inside a run. Each one is limited to the repos you choose, and read-only unless you
        say otherwise. What they return is treated as untrusted, like ticket text.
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
