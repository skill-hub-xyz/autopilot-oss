import { randomBytes } from "node:crypto";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import type { Deps, ObjectStorePort } from "../../ports";
import type { WebCall } from "../route";
import { TokenSecretBehind, TokenSecretFull, type TokenWrite } from "@autopilot/connectors/aws-sm";
import { isFigmaApi, isFigmaMcp } from "@autopilot/core";
import {
  LeaseLost,
  checkLease,
  leaseSignal,
  noteSecret,
  releaseLease,
  takeLease,
  type ConditionalObjects,
  type Lease,
} from "./lease";
import {
  FIGMA_URL,
  MAX_SERVERS,
  NO_BUCKET,
  NO_SECRET,
  SERVERS_KEY,
  isoTime,
  newRev,
  newServerId,
  readSave,
  readServers,
  readTest,
  serverView,
  serversDocument,
  serversOf,
  testKey,
  testOf,
  testRecord,
  tokenKeyOf,
  tokenKeys,
  updateTest,
  upstreamAws,
  type SaveAsked,
  type StoredServer,
  type TestRecord,
} from "./tools";

/**
 * What a person can do to an MCP server: save it, test it in a worker, remove it.
 *
 * A save or a removal holds the lease on the servers (lease.ts) from its first read to its
 * last write, so two at once never lose a token or a server. It reads the token secret as of
 * the version the last change wrote, and writes config/mcp.json only over the version it read.
 * A token is written to Secrets Manager before the server that names it, under a key with the
 * origin it was saved for, and removed before the server goes. A save that stops halfway
 * leaves at worst a server whose token is missing, which runs leave out: never a token a
 * worker would send to another host. No answer ever holds a token.
 *
 * One move takes a token along to another host: off Figma's MCP server, which no token opens,
 * to Figma's API. Both are Figma's, and the token is one for Figma. A save there makes it, and so
 * does a test of a server still there, before the test: its token then opens Figma's API.
 */

/** What a test says when the server is being tested. */
const TESTING = "the server is being tested";

/** What a change says when another one holds the lease for longer than it waits, or wrote the servers meanwhile. */
export const BUSY = "another change to the MCP servers is being saved: try again";

/** What a change says when Secrets Manager's reads still lag behind the last change to the tokens. */
export const NOT_YET = "the last change to the tokens cannot be read yet: try again in a moment";

/** The answer to a change that read the token secret before its reads caught up. */
function notYet(deps: Deps, note: string): HttpResponse {
  deps.recent.note(note, "the token secret's last change cannot be read yet");
  return json(409, { error: NOT_YET });
}

const originOf = (url: string) => new URL(url).origin;

/** What a change under the lease has to work with. */
interface Held {
  lease: Lease;
  /** Stops each request to AWS a margin before the lease ends (lease.ts). */
  signal: AbortSignal;
  writes: ConditionalObjects;
}

/** A change's answer: given at once, or made once the lease is let go (`after`). */
type Outcome = HttpResponse | { after: () => Promise<HttpResponse> };

/**
 * Makes a change to the servers under the lease. What it reads to answer, it reads after the
 * lease is let go: under the lease, AWS is asked only what the change needs.
 */
async function underLease(deps: Deps, note: string, change: (held: Held) => Promise<Outcome>): Promise<HttpResponse> {
  const writes = deps.ui.settings.writes;
  if (!writes) return json(409, { error: NO_BUCKET });
  let lease: Lease | null;
  try {
    lease = await takeLease(deps, writes);
  } catch (error) {
    deps.recent.note(note, `the lease on the MCP servers could not be taken: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (!lease) {
    deps.recent.note(note, "another change to the MCP servers held the lease");
    return json(409, { error: BUSY });
  }
  const signal = leaseSignal(deps, lease);
  let outcome: Outcome;
  try {
    outcome = await change({ lease, signal, writes });
  } catch (error) {
    if (!(error instanceof LeaseLost) && !signal.aborted) throw error;
    deps.recent.note(note, "the change took too long, and stopped before it wrote more");
    return upstreamAws();
  } finally {
    await releaseLease(deps, writes, lease);
  }
  return "after" in outcome ? await outcome.after() : outcome;
}

/** A request that failed because the lease's time ran out counts as that, whatever it threw. */
function stopIfLate(signal: AbortSignal): void {
  if (signal.aborted) throw new LeaseLost();
}

/** The servers as they are under the lease, and the version of their document (null: none yet). */
async function readHeld({ signal, writes }: Held): Promise<{ servers: StoredServer[]; etag: string | null }> {
  const read = await writes.getJsonTagged(SERVERS_KEY, { signal });
  return { servers: serversOf(read?.value ?? null), etag: read?.etag ?? null };
}

/** Writes the servers over the version read. False when another writer changed them since. */
async function writeHeld({ signal, writes }: Held, servers: readonly StoredServer[], etag: string | null): Promise<boolean> {
  const condition = etag === null ? { ifNoneMatch: "*" as const } : { ifMatch: etag };
  return (await writes.putJsonIf(SERVERS_KEY, serversDocument(servers), condition, { signal })) !== null;
}

/**
 * Notes the token secret's new version in the lock, for the next change to read: also when the
 * lease's time ran short, since the version is written. A failure answers as AWS; a lease
 * another copy took stops the change.
 */
async function noteWritten(deps: Deps, note: string, held: Held, written: TokenWrite): Promise<HttpResponse | null> {
  try {
    await noteSecret(deps, held.writes, held.lease, written.version);
    return null;
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    deps.recent.note(note, `the token secret's new version could not be noted: ${safeReason(error)}`);
    return upstreamAws();
  }
}

export async function saveTool({ deps, body, who }: WebCall): Promise<HttpResponse> {
  const { store, objects } = deps.ui;
  if (!store || !objects) return json(409, { error: NO_BUCKET });
  const asked = readSave(body);
  if (typeof asked === "string") return json(400, { error: asked });
  return (await save(deps, { asked }, who.login, "POST /api/settings/tools")).response;
}

/**
 * Saves a server under the lease: as a person asked for it, or (`offFigmaMcp`, its id) moved off
 * Figma's MCP server to Figma's API as it is when the save holds the lease. `server` is the
 * server as it is after: null when it could not be saved.
 */
async function save(
  deps: Deps,
  change: { asked: SaveAsked } | { offFigmaMcp: string },
  login: string,
  note: string,
): Promise<{ response: HttpResponse; server: StoredServer | null }> {
  const { store, objects } = deps.ui;
  if (!store || !objects) return { response: json(409, { error: NO_BUCKET }), server: null };
  const tokens = deps.ui.settings.tokens;
  if ("asked" in change && change.asked.token !== undefined && !tokens) {
    return { response: json(409, { error: NO_SECRET }), server: null };
  }
  let kept: StoredServer | null = null;

  const response = await underLease(deps, note, async (held) => {
    const { lease, signal } = held;
    let read: { servers: StoredServer[]; etag: string | null };
    try {
      read = await readHeld(held);
    } catch (error) {
      stopIfLate(signal);
      deps.recent.note(note, `the MCP servers could not be read: ${safeReason(error)}`);
      return upstreamAws();
    }
    const { servers } = read;
    let asked: SaveAsked;
    if ("asked" in change) asked = change.asked;
    else {
      // The server as it is now, under the lease: what a change made meanwhile set stays.
      const old = servers.find((one) => one.id === change.offFigmaMcp);
      if (!old) return json(404, { error: "no such server" });
      if (!isFigmaMcp(old.url)) {
        // Moved meanwhile, by another test or a save: nothing to move.
        kept = old;
        return json(200, {});
      }
      asked = { id: old.id, name: old.name, url: FIGMA_URL, repos: [...old.repos], access: old.access, dropToken: false };
    }

    const now = isoTime(deps.now());
    let server: StoredServer;
    let forget = false;
    /** The key of a token that goes along to the server's new host: off Figma's MCP server, to its API. */
    let carry: string | null = null;
    if (asked.id === undefined) {
      if (servers.length >= MAX_SERVERS) return json(409, { error: "there are as many servers as there can be" });
      server = {
        id: newServerId(
          asked.name,
          servers.map((one) => one.id),
        ),
        name: asked.name,
        url: asked.url,
        repos: asked.repos,
        access: asked.access,
        token: asked.token !== undefined,
        rev: newRev(),
        addedBy: login,
        addedAt: now,
        changedBy: login,
        changedAt: now,
      };
    } else {
      const old = servers.find((one) => one.id === asked.id);
      if (!old) return json(404, { error: "no such server" });
      // A token is never sent to a host it was not given for: a new host without a new token
      // forgets the old one. (Its key names the old origin, so no worker would send it anyway.)
      // Off Figma's MCP server to its API, Figma's token goes along: no token opens the first.
      const moved = originOf(old.url) !== originOf(asked.url);
      const given = asked.token !== undefined;
      const along = moved && old.token && !given && !asked.dropToken && tokens !== null;
      if (along && isFigmaMcp(old.url) && isFigmaApi(asked.url)) carry = tokenKeyOf(old);
      const token = given || (old.token && !asked.dropToken && (!moved || carry !== null));
      forget = old.token && !token;
      const reconnect = old.url !== asked.url || given || old.token !== token;
      server = {
        ...old,
        name: asked.name,
        url: asked.url,
        repos: asked.repos,
        access: asked.access,
        token,
        rev: reconnect ? newRev() : old.rev,
        changedBy: login,
        changedAt: now,
      };
    }

    checkLease(deps, lease);
    let written: TokenWrite | null = null;
    try {
      const from = { from: lease.secret, signal };
      if (asked.token !== undefined) written = await tokens!.set(server.id, tokenKeyOf(server), asked.token, from);
      else if (forget && tokens) written = await tokens.remove(server.id, from);
      else if (carry !== null && tokens) {
        written = await tokens.move(server.id, carry, tokenKeyOf(server), from);
        // Nothing was kept under the old key: the server has no token where it is now either.
        if (!written) server = { ...server, token: false };
      }
    } catch (error) {
      stopIfLate(signal);
      if (error instanceof TokenSecretFull) return json(409, { error: "the token does not fit" });
      if (error instanceof TokenSecretBehind) return notYet(deps, note);
      deps.recent.note(note, `the token could not be kept: ${safeReason(error)}`);
      return upstreamAws();
    }
    if (written) {
      const failed = await noteWritten(deps, note, held, written);
      if (failed) return failed;
    }

    const saved = servers.some((one) => one.id === server.id)
      ? servers.map((one) => (one.id === server.id ? server : one))
      : [...servers, server];
    checkLease(deps, lease);
    let wrote: boolean;
    try {
      wrote = await writeHeld(held, saved, read.etag);
    } catch (error) {
      stopIfLate(signal);
      deps.recent.note(note, `the MCP server could not be saved: ${safeReason(error)}`);
      return upstreamAws();
    }
    if (!wrote) {
      deps.recent.note(note, "the MCP servers were changed by another writer meanwhile");
      return json(409, { error: BUSY });
    }
    deps.recent.note(note, `${login} saved the MCP server ${server.id}${carry === null ? "" : ", moved to Figma's API"}`);
    kept = server;
    const secret = lease.secret;
    const done = server;
    return {
      after: async () => {
        const [record, keys] = await Promise.all([
          readTest(objects, done.id).catch((): TestRecord => ({})),
          written ? new Set(written.keys) : tokenKeys(deps, note, secret),
        ]);
        return json(200, { server: serverView(done, record, deps.now(), { keys }) });
      },
    };
  });
  return { response, server: response.statusCode === 200 ? kept : null };
}

/** Starts a worker task that connects to the server and lists its tools. */
export async function testTool({ deps, params, request, who }: WebCall): Promise<HttpResponse> {
  const { store, objects } = deps.ui;
  const writes = deps.ui.settings.writes;
  if (!store || !objects || !writes) return json(409, { error: NO_BUCKET });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(409, { error: "the control function does not know its own address" });

  let server: StoredServer | undefined;
  try {
    server = (await readServers(store)).find((one) => one.id === params.id);
    if (!server) return json(404, { error: "no such server" });
    // A server being tested stays as it is.
    if (testOf(server, await readTest(objects, server.id), deps.now())?.state === "running") {
      return json(409, { error: TESTING });
    }
  } catch (error) {
    deps.recent.note("POST /api/settings/tools/test", `the MCP server could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  // No token opens Figma's MCP server: a server still there moves to Figma's API first, with
  // its token, and the test tries that.
  if (isFigmaMcp(server.url)) {
    const moved = await save(deps, { offFigmaMcp: server.id }, who.login, "POST /api/settings/tools/test");
    if (!moved.server) return moved.response;
    server = moved.server;
  }

  // The test's record, read with its version and written only over it: of two tests started
  // at once, one starts.
  let tagged: { value: unknown; etag: string } | null;
  try {
    tagged = await writes.getJsonTagged(testKey(server.id));
  } catch (error) {
    deps.recent.note("POST /api/settings/tools/test", `the test's record could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  const record = testRecord(tagged?.value);
  const now = deps.now();
  if (testOf(server, record, now)?.state === "running") return json(409, { error: TESTING });

  const runId = randomBytes(6).toString("hex");
  const testing = { runId, rev: server.rev, startedAt: isoTime(now), by: who.login };
  // Written before the task starts, so that its report is never earlier than its record.
  let claim: string | null;
  try {
    const condition = tagged === null ? { ifNoneMatch: "*" as const } : { ifMatch: tagged.etag };
    claim = await writes.putJsonIf(testKey(server.id), { v: 1, ...record, testing }, condition);
    if (claim === null) return json(409, { error: TESTING });
  } catch (error) {
    deps.recent.note("POST /api/settings/tools/test", `the test could not be recorded: ${safeReason(error)}`);
    return upstreamAws();
  }

  let outcome;
  try {
    outcome = await launchTask({ deps, claims: { v: 1, kind: "mcp-test", runId, server: server.id }, baseUrl });
  } catch (error) {
    await putBack(writes, server.id, record, claim);
    deps.recent.note("POST /api/settings/tools/test", `the test could not be started: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (outcome.outcome === "busy") {
    await putBack(writes, server.id, record, claim);
    return json(409, { error: "every agent slot is in use" });
  }

  // With the task's address, the screen can learn that a worker stopped without a word. Not
  // over its report, which may have come already, nor over a newer test.
  const taskArn = outcome.taskArn;
  try {
    await updateTest(writes, server.id, runId, (now) => ({ ...now, testing: { ...testing, taskArn } }));
  } catch {
    // The test goes on. Without the address it is called lost only once it is late.
  }
  deps.recent.note("POST /api/settings/tools/test", `${who.login} started a test of ${server.id}, ${runId}`);
  return json(200, { runId });
}

/**
 * Undoes a test's record when its task did not start: only over the version its claim wrote
 * (`claim`), so a newer test's record stays. Best effort.
 */
async function putBack(writes: ConditionalObjects, id: string, record: TestRecord, claim: string): Promise<void> {
  try {
    await writes.putJsonIf(testKey(id), { v: 1, ...record }, { ifMatch: claim });
  } catch {
    // The record says running until it is late; the screen then says the worker never reported.
  }
}

export async function removeTool({ deps, params, who }: WebCall): Promise<HttpResponse> {
  const { store } = deps.ui;
  if (!store) return json(409, { error: NO_BUCKET });
  const note = "POST /api/settings/tools/remove";
  return await underLease(deps, note, async (held) => {
    const { lease, signal } = held;
    let read: { servers: StoredServer[]; etag: string | null };
    try {
      read = await readHeld(held);
    } catch (error) {
      stopIfLate(signal);
      deps.recent.note(note, `the MCP servers could not be read: ${safeReason(error)}`);
      return upstreamAws();
    }
    const server = read.servers.find((one) => one.id === params.id);
    if (!server) return json(404, { error: "no such server" });
    const tokens = deps.ui.settings.tokens;
    checkLease(deps, lease);
    if (server.token && tokens) {
      let written: TokenWrite | null;
      try {
        written = await tokens.remove(server.id, { from: lease.secret, signal });
      } catch (error) {
        stopIfLate(signal);
        if (error instanceof TokenSecretBehind) return notYet(deps, note);
        deps.recent.note(note, `the token could not be removed: ${safeReason(error)}`);
        return upstreamAws();
      }
      if (written) {
        const failed = await noteWritten(deps, note, held, written);
        if (failed) return failed;
      }
    }
    checkLease(deps, lease);
    let kept: boolean;
    try {
      kept = await writeHeld(
        held,
        read.servers.filter((one) => one.id !== server.id),
        read.etag,
      );
    } catch (error) {
      stopIfLate(signal);
      deps.recent.note(note, `the MCP server could not be removed: ${safeReason(error)}`);
      return upstreamAws();
    }
    if (!kept) {
      deps.recent.note(note, "the MCP servers were changed by another writer meanwhile");
      return json(409, { error: BUSY });
    }
    deps.recent.note(note, `${who.login} removed the MCP server ${server.id}`);
    return json(200, { removed: server.id });
  });
}
