import { useId, useState } from "react";
import { isFigmaApi } from "@autopilot/core/screens";
import { SignedOutError } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { McpServer, SuggestedServer } from "../../api/types";
import { Button } from "../../components/Button";
import { Chip, RepoChip } from "../../components/Chip";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo, plural } from "../../lib/format";
import type { Tone } from "../../lib/labels";
import { removeTool, testTool } from "./api";

/** What a server is: Figma's REST API, which Autopilot serves Figma's tool from, or an MCP server. */
const kindOf = (address: string): string => (isFigmaApi(address) ? "Figma API" : "Remote MCP server");

const hostOf = (address: string): string => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

const initialOf = (name: string) => (Array.from(name.trim())[0] ?? "?").toUpperCase();

/** Whether a token is kept, as Secrets Manager says. Null: it could not be read. */
const tokenWords = (hasToken: boolean | null) =>
  hasToken === null ? " · token unknown: the secret could not be read" : hasToken ? " · token kept" : " · no token";

/** How a server stands, as its dot and its word. */
export function serverState(server: McpServer): { label: string; tone: Tone; pulse?: boolean } {
  const test = server.test;
  if (test === null) return { label: "Not tested", tone: "attention" };
  switch (test.state) {
    case "running":
      return { label: "Testing in a worker", tone: "primary", pulse: true };
    case "passed":
      return server.inRuns ? { label: "Working headless", tone: "success" } : { label: "No tools to use", tone: "attention" };
    case "failed":
      return { label: "Test failed", tone: "error" };
    case "lost":
      return { label: "Test lost", tone: "error" };
    default:
      return { label: String((test as { state: unknown }).state), tone: "neutral" };
  }
}

/** What the last test said, and how much the server is used, in a line. */
export function serverLine(server: McpServer, now: number): string {
  const test = server.test;
  if (test === null) return "Not tested since it was saved. Runs get it once a test in a worker passes.";
  const ago = formatAgo(test.at, now);
  switch (test.state) {
    case "running":
      return `A worker is connecting to it now · started ${ago}`;
    case "failed":
    case "lost":
      return `${test.detail} · ${test.state === "failed" ? "tested" : "started"} ${ago}`;
    case "passed": {
      const used = server.runs === null ? "" : ` · used in ${plural(server.runs, "run")}`;
      return `Tested in a worker task ${ago}${used}`;
    }
    default:
      return test.detail;
  }
}

function AccessChip({ access }: { access: McpServer["access"] }) {
  return (
    <span className="access-chip" data-access={access}>
      {access === "read" ? "Read-only" : "Read and write"}
    </span>
  );
}

function Repos({ server }: { server: Pick<McpServer, "repos"> }) {
  if (server.repos.length === 0) return <Chip>All repos</Chip>;
  return (
    <>
      {server.repos.map((repo) => (
        <RepoChip key={repo} repo={repo} />
      ))}
    </>
  );
}

/** One server Claude may be given: how it stands, and what can be done to it. */
export function ServerCard({
  server,
  now,
  editing,
  onEdit,
  onTestStarted,
  onRemoved,
}: {
  server: McpServer;
  now: number;
  /** The form is changing this server. */
  editing: boolean;
  onEdit(): void;
  onTestStarted(runId: string): void;
  onRemoved(): void;
}) {
  const id = useId();
  const [busy, setBusy] = useState<"test" | "remove" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = serverState(server);
  const running = server.test?.state === "running";
  const tools = server.test?.state === "passed" ? server.test.tools : undefined;

  async function test() {
    setBusy("test");
    setError(null);
    try {
      const { runId } = await testTool(server.id);
      onTestStarted(runId);
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(`The test did not start. ${failureWords(cause)}`);
    }
    setBusy(null);
  }

  async function remove() {
    setBusy("remove");
    setError(null);
    try {
      await removeTool(server.id);
      onRemoved();
    } catch (cause) {
      if (cause instanceof SignedOutError) return;
      setError(`${server.name} was not removed. ${failureWords(cause)}`);
      setBusy(null);
      setConfirming(false);
    }
  }

  return (
    <li className="tool" aria-labelledby={`${id}-name`} data-editing={editing ? "" : undefined}>
      <div className="tool__head">
        <span className="tool__mark" aria-hidden="true">
          {initialOf(server.name)}
        </span>
        <div className="tool__title">
          <h3 className="tool__name" id={`${id}-name`}>
            {server.name}
          </h3>
          <p className="tool__sub">
            {kindOf(server.url)} · {hostOf(server.url)}
            {tokenWords(server.hasToken)}
          </p>
        </div>
        <StatusMark tone={state.tone} label={state.label} pulse={state.pulse === true} />
      </div>
      <div className="tool__chips">
        <Repos server={server} />
        <AccessChip access={server.access} />
      </div>
      <p className="tool__line">{serverLine(server, now)}</p>
      {tools !== undefined && (
        <details className="tool__tools">
          <summary>
            {server.access === "write" || tools.allowed.length === tools.total
              ? `Claude may use all ${plural(tools.total, "tool")}`
              : `Claude may use ${tools.allowed.length} of ${plural(tools.total, "tool")}: the ones marked read-only`}
          </summary>
          {tools.allowed.length === 0 ? (
            <p className="tool__line">
              None. The server marks none of its tools read-only, so runs do not get it. Choose read and write to
              give Claude its tools.
            </p>
          ) : (
            <ul className="tool__names" role="list">
              {tools.allowed.map((name) => (
                <li key={name}>
                  <code>{name}</code>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      {error !== null && (
        <p className="tool__error" role="alert">
          {error}
        </p>
      )}
      {confirming ? (
        <div className="tool__confirm" role="group" aria-label={`Remove ${server.name}`}>
          <p className="tool__line">
            Remove {server.name}? Runs stop getting it
            {server.hasToken === true ? ", and its token is deleted" : server.hasToken === null ? ", and any token kept for it is deleted" : ""}.
          </p>
          <div className="tool__actions">
            <Button variant="destructive" size="compact" disabled={busy !== null} onClick={remove}>
              {busy === "remove" ? "Removing" : "Remove"}
            </Button>
            <Button variant="tertiary" size="compact" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <div className="tool__actions">
          <Button variant="tertiary" size="compact" disabled={busy !== null || running} onClick={test}>
            {busy === "test" ? "Starting" : running ? "Testing" : server.test === null ? "Test" : "Test again"}
          </Button>
          <Button variant="tertiary" size="compact" disabled={busy !== null} onClick={onEdit}>
            Edit
          </Button>
          <Button variant="ghost" size="compact" disabled={busy !== null} onClick={() => setConfirming(true)}>
            Remove
          </Button>
        </div>
      )}
    </li>
  );
}

/** A server Autopilot suggests and nobody has set up: Figma, for the tickets that link a design. */
export function SuggestedCard({
  suggestion,
  canConnect,
  onConnect,
}: {
  suggestion: SuggestedServer;
  canConnect: boolean;
  onConnect(): void;
}) {
  const id = useId();
  const waiting =
    suggestion.waiting === null
      ? null
      : suggestion.waiting === 0
        ? "No open ticket links a design there yet."
        : `${plural(suggestion.waiting, "open ticket")} ${suggestion.waiting === 1 ? "links" : "link"} a design there.`;
  return (
    <li className="tool" aria-labelledby={`${id}-name`}>
      <div className="tool__head">
        <span className="tool__mark" aria-hidden="true">
          {initialOf(suggestion.name)}
        </span>
        <div className="tool__title">
          <h3 className="tool__name" id={`${id}-name`}>
            {suggestion.name}
          </h3>
          <p className="tool__sub">
            {kindOf(suggestion.url)} · {suggestion.purpose}
          </p>
        </div>
        <StatusMark tone="attention" label="Not connected" />
      </div>
      <div className="tool__chips">
        <Repos server={suggestion} />
        <AccessChip access="read" />
      </div>
      {waiting !== null && <p className="tool__line">{waiting}</p>}
      <div className="tool__actions">
        <Button variant="secondary" size="compact" disabled={!canConnect} onClick={onConnect}>
          Connect
        </Button>
      </div>
    </li>
  );
}
