import { useRef, useState } from "react";
import type { ConnectorKey, ConnectorState, ConnectorStatus, ConnectorsConfigData } from "../../api/types";
import { DEFAULT_REFRESH_MS, useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Tone } from "../../lib/labels";
import { CONNECTORS_CONFIG_KEY, CONNECTORS_KEY, getConnectors, getConnectorsConfig } from "./api";
import { ConnectorForm, cardLine } from "./ConnectorForm";

/** How often what is kept is read while a worker tests Claude and Codex. */
const TESTING_REFRESH_MS = 5_000;

/** Each connector's name, and what Autopilot uses it for. */
const CONNECTORS: Record<ConnectorKey, { name: string; uses: string }> = {
  linear: { name: "Linear", uses: "Tickets, readiness, Send, comments" },
  github: { name: "GitHub", uses: "Pull requests, checks, merges, deploys" },
  aws: { name: "AWS", uses: "Workers, environment status" },
  claude: { name: "Claude", uses: "Plans and writes each change" },
  codex: { name: "Codex", uses: "Reviews every plan and pull request" },
};

/** What the aws card is used for on an install without AWS, where it is the install's own runner, named by the server. */
const RUNNER_USES = "A worker for each run";

const STATES: Record<ConnectorStatus, { label: string; tone: Tone }> = {
  connected: { label: "Connected", tone: "success" },
  attention: { label: "Needs attention", tone: "attention" },
  missing: { label: "Not set up", tone: "attention" },
  unknown: { label: "Unknown", tone: "neutral" },
};

const SKELETON_CARDS = 5;

/** The connector whose form the address opens (?edit=codex, as Usage links to its admin key). */
function editInAddress(): ConnectorKey | null {
  const named = new URLSearchParams(window.location.search).get("edit");
  return named !== null && Object.hasOwn(CONNECTORS, named) ? (named as ConnectorKey) : null;
}

/** Closing the form takes it out of the address: a reload opens the cards alone. */
function dropEditFromAddress(): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has("edit")) return;
  params.delete("edit");
  const { pathname, hash } = window.location;
  const rest = params.toString();
  window.history.replaceState(window.history.state, "", `${pathname}${rest === "" ? "" : `?${rest}`}${hash}`);
}

/** The connections Autopilot itself runs on, each checked live. */
export function Connectors() {
  const now = useNow();
  const { data, loading, error, reload } = useResource(CONNECTORS_KEY, getConnectors);
  const [editing, setEditing] = useState<ConnectorKey | null>(editInAddress);
  // Each card's Edit button, to give focus back to on Close.
  const editButtons = useRef(new Map<ConnectorKey, HTMLButtonElement>());
  const [fast, setFast] = useState(false);
  // What can be set, and what may be shown of each value. Without it the cards are as they were.
  const kept = useResource(CONNECTORS_CONFIG_KEY, getConnectorsConfig, {
    refreshMs: fast ? TESTING_REFRESH_MS : DEFAULT_REFRESH_MS,
  });
  const config = kept.data;
  const testing = config?.test?.state === "running";
  if (testing !== fast) setFast(testing);
  return (
    <div className="settings__section">
      <div className="settings__intro">
        <p className="settings__lead">
          Required connections Autopilot itself runs on. They use typed APIs and webhooks, not MCP.
        </p>
        <div className="settings__meta">
          <DataAge at={data?.generatedAt ?? null} failed={error !== null} />
          <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
            {loading ? "Refreshing" : "Refresh"}
          </Button>
        </div>
      </div>
      {data === null ? (
        error === null ? (
          <ul className="connector-grid" role="list" aria-busy="true" aria-label="Checking the connectors">
            {Array.from({ length: SKELETON_CARDS }, (_, i) => (
              <li key={i} className="connector" aria-hidden="true">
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
                detail={`The connectors could not be checked. ${error}`}
                action={
                  <Button variant="tertiary" onClick={reload}>
                    Retry
                  </Button>
                }
              />
            </div>
          </div>
        )
      ) : (
        <>
          {error !== null && (
            <Notice
              action={
                <Button variant="tertiary" size="compact" onClick={reload}>
                  Retry
                </Button>
              }
            >
              The request failed. {error} Showing what was checked {formatAgo(data.generatedAt, now)}.
            </Notice>
          )}
          <ul className="connector-grid" role="list">
            {data.connectors.map((connector) => (
              <ConnectorCard
                key={connector.key}
                connector={connector}
                now={now}
                config={config}
                editing={editing === connector.key}
                onEdit={() => setEditing(connector.key)}
                editButton={(button) => {
                  if (button) editButtons.current.set(connector.key, button);
                  else editButtons.current.delete(connector.key);
                }}
              />
            ))}
          </ul>
          {editing !== null && config !== null && (
            <ConnectorForm
              key={editing}
              connector={editing}
              config={config}
              now={now}
              onClose={() => {
                editButtons.current.get(editing)?.focus();
                dropEditFromAddress();
                setEditing(null);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

function ConnectorCard({
  connector,
  now,
  config,
  editing,
  onEdit,
  editButton,
}: {
  connector: ConnectorState;
  now: number;
  /** What can be set here. Null until it is read: then there is nothing to edit yet. */
  config: ConnectorsConfigData | null;
  editing: boolean;
  onEdit(): void;
  editButton(button: HTMLButtonElement | null): void;
}) {
  const usual = (CONNECTORS as Record<string, { name: string; uses: string } | undefined>)[connector.key];
  // Without AWS the aws card is the install's runner (Docker, Kubernetes): its name, and no AWS details.
  const runner = connector.key === "aws" && connector.name !== undefined;
  const known = usual && (runner ? { name: connector.name!, uses: RUNNER_USES } : usual);
  const state = newestWord(connector, config) ??
    (STATES as Record<string, { label: string; tone: Tone } | undefined>)[connector.state] ?? {
      label: connector.state,
      tone: "neutral" as const,
    };
  const seen = connector.seenAt ? formatAgo(connector.seenAt, now) : "";
  const changed = config && known ? cardLine(connector.key, config, now) : null;
  return (
    <li className="connector" data-editing={editing ? "" : undefined}>
      <div className="connector__head">
        <h3 className="connector__name">{known?.name ?? connector.key}</h3>
        <StatusMark tone={state.tone} label={state.label} />
      </div>
      <p className="connector__detail">
        {connector.detail}
        {seen !== "" && ` · ${seen}`}
      </p>
      {connector.secretChangedAt !== undefined && changed === null && <SecretChanged at={connector.secretChangedAt} now={now} />}
      {changed !== null && <p className="connector__detail">{changed}</p>}
      {known && <p className="connector__uses">{known.uses}</p>}
      {config && known && !runner && (
        <div className="tool__actions">
          <Button ref={editButton} variant="tertiary" size="compact" aria-expanded={editing} onClick={onEdit}>
            {connector.key === "aws" ? "Details" : "Edit"}
          </Button>
        </div>
      )}
    </li>
  );
}

/**
 * Claude's and Codex's card: the newest word on it decides how it stands. The connectors' check
 * says how the last run went (at `seenAt`); a test in a worker since says more. A failed test
 * after the last run that worked makes the card fail. Null: the check's own word stands.
 */
function newestWord(connector: ConnectorState, config: ConnectorsConfigData | null): { label: string; tone: Tone } | null {
  if (connector.key !== "claude" && connector.key !== "codex") return null;
  const test = config?.test;
  if (!test || test.state === "running") return null;
  const runAt = connector.seenAt ? Date.parse(connector.seenAt) : Number.NEGATIVE_INFINITY;
  if (Date.parse(test.at) <= runAt) return null;
  const tried = test[connector.key];
  if (test.state === "lost" || tried?.ok === false) return { label: "Failed in a worker", tone: "error" };
  if (tried?.ok) return STATES.connected;
  return null;
}

/** When the worker's secret, which holds this token or key, last changed. It has no expiry to show. */
function SecretChanged({ at, now }: { at: string | null; now: number }) {
  if (at === null) return <p className="connector__detail">Worker secret last changed: unknown</p>;
  return (
    <p className="connector__detail">
      Worker secret last changed{" "}
      <time dateTime={at} title={new Date(at).toLocaleString()}>
        {formatAgo(at, now)}
      </time>
    </p>
  );
}
