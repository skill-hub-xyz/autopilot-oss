import type { McpServer } from "../../api/types";

/**
 * What a person has just done to a server, shown at once and until the server's list says
 * so too. A list read before the change, which can still arrive after it, does not undo it
 * on screen. A change the list never shows (someone else undid it) is let go after a while.
 */
export type Pending =
  | { kind: "saved"; server: McpServer; at: number }
  | { kind: "removed"; id: string; at: number }
  | { kind: "testing"; id: string; runId: string; at: number };

export const PENDING_MS = 120_000;

const idOf = (change: Pending) => (change.kind === "saved" ? change.server.id : change.id);

/** Whether the list shows the change already. */
export function shows(change: Pending, servers: readonly McpServer[]): boolean {
  const server = servers.find((one) => one.id === idOf(change));
  switch (change.kind) {
    case "saved":
      return server !== undefined && Date.parse(server.changedAt) >= Date.parse(change.server.changedAt);
    case "removed":
      return server === undefined;
    case "testing":
      // A server the list does not have yet may be one just saved: the test waits for it.
      return server !== undefined && server.test?.runId === change.runId;
  }
}

/** The changes still to show over the list. */
export function stillPending(changes: readonly Pending[], servers: readonly McpServer[] | null, now: number): Pending[] {
  return changes.filter((change) => now - change.at < PENDING_MS && (servers === null || !shows(change, servers)));
}

/** A new change. One that removes a server makes what was done to it before moot. */
export function addPending(changes: readonly Pending[], change: Pending): Pending[] {
  const id = idOf(change);
  const kept = changes.filter((one) => {
    if (idOf(one) !== id) return true;
    if (change.kind === "removed") return false;
    return change.kind === "saved" ? one.kind !== "saved" : one.kind !== "testing";
  });
  return [...kept, change];
}

/** The list as it is once the changes are made. */
export function withPending(servers: readonly McpServer[], changes: readonly Pending[]): McpServer[] {
  let out = [...servers];
  for (const change of changes) {
    if (change.kind === "saved") {
      const at = out.findIndex((one) => one.id === change.server.id);
      if (at === -1) out.push(change.server);
      else out[at] = change.server;
    } else if (change.kind === "removed") {
      out = out.filter((one) => one.id !== change.id);
    } else {
      const started = new Date(change.at).toISOString();
      out = out.map((one) =>
        one.id === change.id ? { ...one, test: { state: "running", runId: change.runId, at: started, detail: "" } } : one,
      );
    }
  }
  return out;
}
