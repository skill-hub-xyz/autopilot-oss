import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { startedByFor, startedByForTask } from "@autopilot/core";
import { LaunchConflict, type TaskState, type TaskSummary } from "./aws";
import type { LogLine as RunLogLine, LogPage } from "./cloudwatch-logs";
import type { LogLine as SearchLine, LogSearch, LogSearchResult } from "./aws-readonly";
import { lineMatcher } from "./log-filter";
import type { StopOutcome, WorkerTask } from "./worker-tasks";

/**
 * The runner for an install without AWS (docker compose): each run is a fresh container of the
 * worker image, started through the Docker Engine API on the socket mounted into the API's
 * container. It answers what ECS, its task-stopping and CloudWatch Logs answer elsewhere, in their
 * shapes, so the control function works unchanged:
 *
 * - A worker gets the environment an ECS task gets: what the launch passes in, the worker secret's
 *   values and the MCP servers' tokens (read at each launch, as ECS reads them when a task starts),
 *   and the shared "saves" volume where ECS mounts the shared file system. It joins the install's
 *   network, and calls the API at its address on it.
 * - It carries labels: which install it is of, the task id, what it was started for and the run's
 *   id. Only containers with this install's label are listed, stopped or read.
 * - A container's name comes from the launch's client token: a launch sent twice starts one
 *   container, and a different launch under the same token is refused (LaunchConflict), as ECS does.
 * - When it ends, its log and a short record of how it ended are kept on the data volume, and the
 *   container is removed. ECS remembers a stopped task for about an hour, and so does this; the log
 *   is kept for 30 days, where CloudWatch keeps it.
 * - Stop sends SIGTERM, and SIGKILL 30 seconds later, as ECS does.
 * - Who asked a worker to stop is kept beside its record until it is tidied away: a person (Stop),
 *   which ECS calls UserInitiated, or the install itself (stopAll: `docker compose down`, `stop`,
 *   or an upgrade's recreation), which is INSTALL_STOP_CODE. A run the install stopped goes on by
 *   itself once Autopilot is back (restart.ts); a person's Stop is never undone.
 *
 * Nothing here is used on AWS.
 */

/** How long a stopped worker is listed and described, as ECS remembers a stopped task. */
export const STOPPED_REMEMBERED_MS = 60 * 60_000;
/** How long an ended worker's log is kept. */
export const LOGS_KEPT_MS = 30 * 24 * 60 * 60_000;
/** Between SIGTERM and SIGKILL, as ECS waits. */
export const STOP_GRACE_MS = 30_000;
/**
 * A worker made and not started after this was left so by a launch that never came back (the API
 * stopped between the two): it fails to start, as ECS says of a task that could not. A launch
 * starts what it made within a moment.
 */
export const CREATED_GRACE_MS = 10 * 60_000;
/**
 * The stop code of a worker the install stopped (stopAll), in ECS's place: not a person's Stop, nor
 * AWS's. The compose file's pre_stop hook looks for it in the API's code (docker-compose.yml).
 */
export const INSTALL_STOP_CODE = "InstallStopped";
const INSTALL_STOP_REASON = "Autopilot was stopped or upgraded";
/**
 * How long the install counts as stopping after stopAll began: the API holds the jobs handed to it
 * meanwhile for its next start (server.ts). Longer than any stop takes; a mark this old was left by
 * a stop that did not go through.
 */
export const STOPPING_HOLD_MS = 10 * 60_000;
const STOPPING_FILE = "install-stopping";

/** Who asked a worker to stop, and when. */
interface StopAsked {
  at: number;
  by: "person" | "install";
}

/** What ECS would say of a task stopped so. */
const stopOf = (asked: StopAsked): Pick<TaskState, "stopCode" | "stoppedReason"> =>
  asked.by === "install" ? { stopCode: INSTALL_STOP_CODE, stoppedReason: INSTALL_STOP_REASON } : { stopCode: "UserInitiated", stoppedReason: "Task stopped by user" };
/** Lines read at most in one read of a worker's log: as many as three CloudWatch pages. */
const PAGE_LINES = 3_000;
/** Lines a search finds at most. */
const SEARCH_LINES = 20_000;

const TASK_ID = /^[0-9a-f]{32}$/;
const NAME_PREFIX = "autopilot-worker-";
const STREAM_PREFIX = "run/worker/";

export const LABELS = {
  install: "autopilot.install",
  taskId: "autopilot.task-id",
  startedBy: "autopilot.started-by",
  runId: "autopilot.run-id",
  controlUrl: "autopilot.control-url",
  request: "autopilot.request",
} as const;

export interface EngineAnswer {
  status: number;
  body: Buffer;
}

/** The Docker Engine API, as the runner calls it. DockerEngine speaks it over the socket; tests give a stand-in socket. */
export interface EngineLike {
  call(method: string, path: string, body?: unknown, options?: { timeoutMs?: number | null }): Promise<EngineAnswer>;
}

/** The Docker Engine API over its Unix socket. */
export class DockerEngine implements EngineLike {
  constructor(readonly socketPath: string) {}

  call(method: string, apiPath: string, body?: unknown, options: { timeoutMs?: number | null } = {}): Promise<EngineAnswer> {
    const timeoutMs = options.timeoutMs === undefined ? 30_000 : options.timeoutMs;
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const sent = request(
        {
          socketPath: this.socketPath,
          method,
          path: apiPath,
          headers: { host: "docker", ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}) },
          ...(timeoutMs === null ? {} : { timeout: timeoutMs }),
        },
        (answer) => {
          const chunks: Buffer[] = [];
          answer.on("data", (chunk: Buffer) => chunks.push(chunk));
          answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks) }));
          answer.on("error", reject);
        },
      );
      sent.on("timeout", () => sent.destroy(Object.assign(new Error("Docker did not answer in time"), { name: "TimeoutError" })));
      sent.on("error", reject);
      sent.end(payload);
    });
  }
}

/** Docker refused or failed a call: its status and its own message. */
export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Docker answered ${status}: ${message.slice(0, 300)}`);
    this.name = "DockerError";
  }
}

export interface DockerRunnerOptions {
  engine: EngineLike;
  /** The worker image, such as ghcr.io/example/autopilot-worker:latest. */
  image: string;
  /** The network the workers join: the install's own, where the API is. */
  network?: string;
  /** The volume mounted as the shared file system ("saves"). Left out: runs save nothing between workers. */
  savesVolume?: string;
  /** Where a worker sees it: AUTOPILOT_SHARED_DIR. */
  savesPath?: string;
  /** Where ended workers' records and logs are kept, on the data volume. */
  recordsDir: string;
  /** Tells this install's containers from any other's on the same machine. */
  install: string;
  /** The worker secret's values and the MCP servers' tokens, read at each launch. Never written down. */
  workerEnvironment: () => Promise<Record<string, string>>;
  /**
   * The API's address as the launch names it (the public one, what the function calls its own) and
   * as a worker reaches it on the network (http://api:8080): a worker is given the second.
   */
  controlAddress?: { public: string; service: string };
  /** Watches each worker it starts and tidies it away when it ends. Left out: on; tests turn it off. */
  watch?: boolean;
  now?: () => number;
  /** One line about what happened, for the API's own log. Never a value. */
  say?: (line: string) => void;
}

interface Listed {
  Id: string;
  Names?: string[];
  Labels?: Record<string, string>;
  State?: string;
  Created?: number;
}

interface Inspected {
  Id: string;
  Name?: string;
  Created?: string;
  Config?: { Labels?: Record<string, string> };
  State?: {
    Status?: string;
    ExitCode?: number;
    OOMKilled?: boolean;
    Error?: string;
    StartedAt?: string;
    FinishedAt?: string;
  };
}

/** How an ended worker ended, kept beside its log. */
export interface WorkerRecord {
  taskId: string;
  startedBy?: string;
  runId?: string;
  controlUrl?: string;
  request?: string;
  createdAt?: string;
  stoppedAt: string;
  stopCode: string;
  stoppedReason?: string;
  containerReason?: string;
  exitCode?: number;
}

const ZERO_TIME = "0001-01-01T00:00:00Z";
const isoOrUndefined = (value: string | undefined) => (value && value !== ZERO_TIME && !Number.isNaN(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : undefined);

/** The status ECS would give, from Docker's. */
function statusOf(state: string | undefined): string {
  switch (state) {
    case "created":
      return "PENDING";
    case "running":
    case "paused":
    case "restarting":
      return "RUNNING";
    case "removing":
      return "DEPROVISIONING";
    default:
      return "STOPPED";
  }
}

const ended = (state: string | undefined) => state === "exited" || state === "dead";

/** A log line's time, as Docker writes it (RFC 3339 with up to nine digits of seconds), in nanoseconds. */
export function nanosOf(stamp: string): bigint | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(stamp);
  if (!match) return null;
  const seconds = Date.parse(`${match[1]}${match[3]}`);
  if (Number.isNaN(seconds)) return null;
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

interface Stamped {
  nanos: bigint;
  message: string;
}

/** Docker's log answer for a container without a terminal: frames of an 8-byte head and a part. */
export function demultiplex(body: Buffer): string {
  const parts: Buffer[] = [];
  let at = 0;
  while (at + 8 <= body.length) {
    const kind = body[at];
    const size = body.readUInt32BE(at + 4);
    if (kind === undefined || kind > 2 || body[at + 1] !== 0 || body[at + 2] !== 0 || body[at + 3] !== 0) {
      // Not framed after all: a container with a terminal answers plain text.
      return body.toString("utf8");
    }
    parts.push(body.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Lines of "<time> <message>", as Docker gives them with timestamps and as they are kept. */
function stampedLines(text: string): Stamped[] {
  const lines: Stamped[] = [];
  for (const raw of text.split("\n")) {
    if (raw === "") continue;
    const space = raw.indexOf(" ");
    const nanos = space === -1 ? null : nanosOf(raw.slice(0, space));
    if (nanos === null) continue;
    lines.push({ nanos, message: raw.slice(space + 1).replace(/\r$/, "") });
  }
  return lines;
}

const msOf = (nanos: bigint) => Number(nanos / 1_000_000n);
const sinceParam = (nanos: bigint) => `${nanos / 1_000_000_000n}.${(nanos % 1_000_000_000n).toString().padStart(9, "0")}`;

export class DockerRunner {
  private readonly now: () => number;
  private readonly say: (line: string) => void;
  private readonly savesPath: string;
  /** Kills waiting to be sent to workers asked to stop, by task id. */
  private readonly kills = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: DockerRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.say = options.say ?? (() => undefined);
    this.savesPath = options.savesPath ?? "/mnt/autopilot";
  }

  /** What a task's ARN is here: an id in ECS's place, of which the last part is the task's id. */
  static arnOf(taskId: string): string {
    return `docker:task/${taskId}`;
  }

  private static idOf(arnOrId: string): string {
    return arnOrId.split("/").pop() ?? "";
  }

  private async json<T>(method: string, apiPath: string, body?: unknown, ok: readonly number[] = []): Promise<{ status: number; value: T | null }> {
    const answer = await this.options.engine.call(method, apiPath, body);
    if (answer.status >= 400 && !ok.includes(answer.status)) throw new DockerError(answer.status, messageOf(answer.body));
    const text = answer.body.toString("utf8");
    return { status: answer.status, value: text.trim() === "" ? null : (JSON.parse(text) as T) };
  }

  /** This install's containers, of every state. */
  private async listed(): Promise<Listed[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABELS.install}=${this.options.install}`] }));
    const { value } = await this.json<Listed[]>("GET", `/containers/json?all=1&filters=${filters}`);
    return (value ?? []).filter((one) => TASK_ID.test(one.Labels?.[LABELS.taskId] ?? ""));
  }

  /** One of this install's containers by its task id. Null when there is none. */
  private async inspect(taskId: string): Promise<Inspected | null> {
    if (!TASK_ID.test(taskId)) return null;
    const { status, value } = await this.json<Inspected>("GET", `/containers/${NAME_PREFIX}${taskId}/json`, undefined, [404]);
    if (status === 404 || !value) return null;
    if (value.Config?.Labels?.[LABELS.install] !== this.options.install) return null;
    return value;
  }

  // --- What ECS answers: the launcher ---

  /** Workers running or about to. */
  async countRunning(): Promise<number> {
    return (await this.listed()).filter((one) => !ended(one.State)).length;
  }

  /** Running workers started for this ticket. */
  async findForIssue(issueKey: string): Promise<string[]> {
    const startedBy = startedByFor(issueKey);
    return (await this.listed())
      .filter((one) => !ended(one.State) && one.Labels?.[LABELS.startedBy] === startedBy)
      .map((one) => DockerRunner.arnOf(one.Labels![LABELS.taskId]!));
  }

  /** Null when the worker is not known: never started, or ended more than an hour ago. */
  async describe(taskArn: string): Promise<TaskState | null> {
    const taskId = DockerRunner.idOf(taskArn);
    const live = await this.inspect(taskId);
    if (live) return this.stateOfLive(live);
    const record = await this.record(taskId);
    return record && this.remembered(record) ? this.stateOfRecord(record) : null;
  }

  async recentTasks(): Promise<TaskSummary[]> {
    const summaries: TaskSummary[] = [];
    const seen = new Set<string>();
    for (const one of await this.listed()) {
      const taskId = one.Labels![LABELS.taskId]!;
      const live = await this.inspect(taskId).catch(() => null);
      if (!live) continue;
      seen.add(taskId);
      summaries.push({
        taskId,
        ...(live.Config?.Labels?.[LABELS.startedBy] ? { startedBy: live.Config.Labels[LABELS.startedBy] } : {}),
        ...(isoOrUndefined(live.Created) ? { createdAt: isoOrUndefined(live.Created) } : {}),
        ...(ended(live.State?.Status) && isoOrUndefined(live.State?.FinishedAt) ? { stoppedAt: isoOrUndefined(live.State?.FinishedAt) } : {}),
        ...(await this.stateOfLive(live)),
      });
    }
    for (const record of await this.records()) {
      if (seen.has(record.taskId) || !this.remembered(record)) continue;
      summaries.push({
        taskId: record.taskId,
        ...(record.startedBy ? { startedBy: record.startedBy } : {}),
        ...(record.createdAt ? { createdAt: record.createdAt } : {}),
        stoppedAt: record.stoppedAt,
        ...this.stateOfRecord(record),
      });
    }
    return summaries.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  }

  /**
   * Starts one worker. The same client token always names the same container: the very same
   * launch again answers with it, a different one is a LaunchConflict, as ECS answers.
   */
  async launch(
    input: ({ issueKey: string } | { task: string }) & { clientToken: string; environment: Record<string, string> },
  ): Promise<string> {
    const taskId = createHash("sha256").update(input.clientToken).digest("hex").slice(0, 32);
    const arn = DockerRunner.arnOf(taskId);
    const startedBy = "task" in input ? startedByForTask(input.task) : startedByFor(input.issueKey);
    const asked = createHash("sha256")
      .update(JSON.stringify({ startedBy, environment: Object.entries(input.environment).sort(([a], [b]) => a.localeCompare(b)) }))
      .digest("hex");

    // Ended already, and still remembered: ECS still holds the token of a task that stopped within the hour.
    const kept = await this.record(taskId);
    if (kept && this.remembered(kept)) {
      if (kept.request === asked) return arn;
      throw new LaunchConflict([arn]);
    }

    const given = input.environment;
    const control = this.options.controlAddress;
    const environment: Record<string, string> = {
      ...(await this.options.workerEnvironment()),
      ...given,
      AUTOPILOT_RUNTIME: "docker",
      ...(this.options.savesVolume ? { AUTOPILOT_SHARED_DIR: this.savesPath } : {}),
    };
    if (control && environment.AUTOPILOT_CONTROL_URL?.replace(/\/+$/, "") === control.public.replace(/\/+$/, "")) {
      environment.AUTOPILOT_CONTROL_URL = control.service;
    }
    const labels: Record<string, string> = {
      [LABELS.install]: this.options.install,
      [LABELS.taskId]: taskId,
      [LABELS.startedBy]: startedBy,
      [LABELS.request]: asked,
      ...(given.AUTOPILOT_RUN_ID ? { [LABELS.runId]: given.AUTOPILOT_RUN_ID } : {}),
      ...(given.AUTOPILOT_CONTROL_URL ? { [LABELS.controlUrl]: given.AUTOPILOT_CONTROL_URL } : {}),
    };
    const spec = {
      Image: this.options.image,
      Env: Object.entries(environment).map(([name, value]) => `${name}=${value}`),
      Labels: labels,
      HostConfig: {
        ...(this.options.network ? { NetworkMode: this.options.network } : {}),
        ...(this.options.savesVolume ? { Mounts: [{ Type: "volume", Source: this.options.savesVolume, Target: this.savesPath }] } : {}),
        LogConfig: { Type: "json-file", Config: { "max-size": "100m", "max-file": "3" } },
      },
    };
    const name = `${NAME_PREFIX}${taskId}`;
    let made = await this.options.engine.call("POST", `/containers/create?name=${name}`, spec);
    if (made.status === 404 && /no such image/i.test(messageOf(made.body))) {
      await this.pull();
      made = await this.options.engine.call("POST", `/containers/create?name=${name}`, spec);
    }
    if (made.status === 409) {
      const there = await this.inspect(taskId);
      if (there?.Config?.Labels?.[LABELS.request] !== asked) throw new LaunchConflict([arn]);
      // The very same launch made it before, and never got to start it (the answer to its create
      // was lost, or the API stopped in between): it is started now, as a launch starts what it made.
      if (there.State?.Status === "created") await this.startMade(taskId, labels);
      return arn;
    }
    if (made.status >= 400) throw new DockerError(made.status, messageOf(made.body));
    await this.startMade(taskId, labels);
    return arn;
  }

  /**
   * Starts a worker that was made, and watches it. One that cannot start is kept as ECS answers a
   * task that could not start (it is started and stops at once, with why), and removed.
   */
  private async startMade(taskId: string, labels: Record<string, string>): Promise<void> {
    const name = `${NAME_PREFIX}${taskId}`;
    const started = await this.options.engine.call("POST", `/containers/${name}/start`);
    if (started.status >= 400 && started.status !== 304) {
      const why = messageOf(started.body);
      this.say(`A worker could not start: ${why.slice(0, 200)}`);
      await this.failedToStart(taskId, labels, new Date(this.now()).toISOString(), `The worker could not start: ${why.slice(0, 300)}`);
      return;
    }
    if (this.options.watch !== false) this.watchEnd(taskId);
  }

  /** Keeps a worker that never started as ECS keeps a task that failed to start, and removes its container. */
  private async failedToStart(taskId: string, labels: Record<string, string>, createdAt: string, why: string): Promise<void> {
    await this.keep({
      taskId,
      ...(labels[LABELS.startedBy] ? { startedBy: labels[LABELS.startedBy] } : {}),
      ...(labels[LABELS.runId] ? { runId: labels[LABELS.runId] } : {}),
      ...(labels[LABELS.controlUrl] ? { controlUrl: labels[LABELS.controlUrl] } : {}),
      ...(labels[LABELS.request] ? { request: labels[LABELS.request] } : {}),
      createdAt,
      stoppedAt: new Date(this.now()).toISOString(),
      stopCode: "TaskFailedToStart",
      stoppedReason: why,
    });
    await this.options.engine.call("DELETE", `/containers/${NAME_PREFIX}${taskId}?force=1`).catch(() => undefined);
  }

  /** Pulls the worker image, for an install that did not build it. */
  private async pull(): Promise<void> {
    const image = this.options.image;
    const at = image.lastIndexOf(":");
    const named = at > image.lastIndexOf("/") ? { from: image.slice(0, at), tag: image.slice(at + 1) } : { from: image, tag: "latest" };
    this.say(`Pulling the worker image ${image}`);
    const answer = await this.options.engine.call(
      "POST",
      `/images/create?fromImage=${encodeURIComponent(named.from)}&tag=${encodeURIComponent(named.tag)}`,
      undefined,
      { timeoutMs: 30 * 60_000 },
    );
    const text = answer.body.toString("utf8");
    const failed = /"error"\s*:/.test(text);
    if (answer.status >= 400 || failed) throw new DockerError(answer.status >= 400 ? answer.status : 500, failed ? text.slice(text.lastIndexOf('"error"')) : text);
  }

  /** Waits for a worker to end, then keeps its log and record and removes it. Never throws. */
  private watchEnd(taskId: string): void {
    void this.options.engine
      .call("POST", `/containers/${NAME_PREFIX}${taskId}/wait`, undefined, { timeoutMs: null })
      .then(() => this.tidy(taskId))
      .catch(() => undefined);
  }

  // --- Stop run: what ECS's task-stopping answers ---

  /** Stop run's view of one worker. Null when it is not known. */
  async workerTask(taskId: string): Promise<WorkerTask | null> {
    const live = await this.inspect(taskId);
    if (live) {
      const labels = live.Config?.Labels ?? {};
      return {
        taskId,
        lastStatus: statusOf(live.State?.Status),
        desiredStatus: (await this.stopAsked(taskId)) ? "STOPPED" : "RUNNING",
        tagged: true,
        ...(labels[LABELS.startedBy] ? { startedBy: labels[LABELS.startedBy] } : {}),
        ...(labels[LABELS.runId] ? { runId: labels[LABELS.runId] } : {}),
        ...(ended(live.State?.Status) && isoOrUndefined(live.State?.FinishedAt) ? { stoppedAt: isoOrUndefined(live.State?.FinishedAt) } : {}),
      };
    }
    const record = await this.record(taskId);
    if (!record || !this.remembered(record)) return null;
    return {
      taskId,
      lastStatus: "STOPPED",
      desiredStatus: "STOPPED",
      tagged: true,
      ...(record.startedBy ? { startedBy: record.startedBy } : {}),
      ...(record.runId ? { runId: record.runId } : {}),
      stoppedAt: record.stoppedAt,
    };
  }

  /** Stops a run's worker, after checking that it is this install's and the run's. */
  async stopRun(taskId: string, runId: string, _reason: string): Promise<StopOutcome> {
    const task = await this.workerTask(taskId);
    if (!task) return { kind: "over", task: null };
    if (!task.startedBy?.startsWith("autopilot/")) return { kind: "refused", why: "not_autopilot" };
    if (task.runId !== runId) return { kind: "refused", why: "other_run" };
    if (task.lastStatus === "STOPPED") return { kind: "over", task };
    if (task.desiredStatus === "STOPPED") return { kind: "stopping", task };
    await mkdir(this.options.recordsDir, { recursive: true });
    // A person's Stop: the time alone, as it has always been kept.
    await writeFile(this.stopFile(taskId), new Date(this.now()).toISOString(), "utf8");
    const name = `${NAME_PREFIX}${taskId}`;
    const sent = await this.options.engine.call("POST", `/containers/${name}/kill?signal=SIGTERM`);
    if (sent.status >= 400 && sent.status !== 409) throw new DockerError(sent.status, messageOf(sent.body));
    this.kills.set(
      taskId,
      setTimeout(() => {
        this.kills.delete(taskId);
        void this.options.engine.call("POST", `/containers/${name}/kill?signal=SIGKILL`).catch(() => undefined);
      }, STOP_GRACE_MS),
    );
    return { kind: "stopped", task };
  }

  private stopFile(taskId: string): string {
    return path.join(this.options.recordsDir, `${taskId}.stop`);
  }

  /** Who asked the worker to stop: a person's Stop keeps the time alone, the install's "install" and the time. */
  private async stopAsked(taskId: string): Promise<StopAsked | null> {
    const kept = (await readFile(this.stopFile(taskId), "utf8").catch(() => null))?.trim() ?? null;
    if (kept === null) return null;
    const byInstall = kept.startsWith("install ");
    const at = Date.parse(byInstall ? kept.slice("install ".length) : kept);
    return Number.isNaN(at) ? null : { at, by: byInstall ? "install" : "person" };
  }

  private stoppingFile(): string {
    return path.join(this.options.recordsDir, STOPPING_FILE);
  }

  /** Whether the install is being stopped (stopAll began less than STOPPING_HOLD_MS ago, and the API has not started since). */
  async installStopping(): Promise<boolean> {
    const at = Date.parse((await readFile(this.stoppingFile(), "utf8").catch(() => "")).trim());
    return !Number.isNaN(at) && this.now() - at < STOPPING_HOLD_MS;
  }

  /** The API has started: the install is no longer stopping. */
  async installStarted(): Promise<void> {
    await rm(this.stoppingFile(), { force: true });
  }

  // --- What CloudWatch Logs answers ---

  /** What a worker printed, from the start or after `after`. Null when it has printed nothing that is kept. */
  async read(taskId: string, after?: string): Promise<LogPage | null> {
    if (!TASK_ID.test(taskId)) return null;
    const from = after && /^\d+$/.test(after) ? BigInt(after) : null;
    const lines = await this.linesOf(taskId, from);
    if (lines === null) return null;
    const page = lines.filter((line) => from === null || line.nanos > from).slice(0, PAGE_LINES);
    const last = page.at(-1);
    return {
      lines: page.map((line): RunLogLine => ({ message: line.message, at: msOf(line.nanos) })),
      next: last ? last.nanos.toString() : (after ?? ""),
    };
  }

  /** The worker whose log holds a run's events, by the run's id it was started with. */
  async findTask(runId: string, since: number): Promise<string | null> {
    for (const one of await this.listed()) {
      if (one.Labels?.[LABELS.runId] === runId) return one.Labels[LABELS.taskId] ?? null;
    }
    for (const record of await this.records()) {
      if (record.runId === runId && Date.parse(record.stoppedAt) >= since) return record.taskId;
    }
    return null;
  }

  /** The lines that fit a pattern, in every worker's log (live and kept), oldest first. */
  async search(input: LogSearch): Promise<LogSearchResult> {
    const matches = lineMatcher(input.pattern);
    const wanted = input.streams ? new Set(input.streams) : null;
    const since = BigInt(Math.max(0, Math.floor(input.since))) * 1_000_000n;
    const until = input.until === undefined ? null : BigInt(Math.floor(input.until)) * 1_000_000n;
    const ids = new Set<string>();
    for (const one of await this.listed()) ids.add(one.Labels![LABELS.taskId]!);
    for (const record of await this.records()) {
      if (Date.parse(record.stoppedAt) >= Number(since / 1_000_000n)) ids.add(record.taskId);
    }
    const found: SearchLine[] = [];
    let complete = true;
    for (const taskId of ids) {
      const stream = `${STREAM_PREFIX}${taskId}`;
      if (wanted && !wanted.has(stream)) continue;
      const lines = await this.linesOf(taskId, since > 0n ? since - 1n : null).catch(() => null);
      for (const line of lines ?? []) {
        if (line.nanos < since || (until !== null && line.nanos > until) || !matches(line.message)) continue;
        if (found.length >= SEARCH_LINES) {
          complete = false;
          break;
        }
        found.push({ stream, at: msOf(line.nanos), message: line.message });
      }
    }
    found.sort((a, b) => a.at - b.at);
    // Everything is searched at once: there is never a token to go on from.
    return { lines: found, complete, nextToken: null };
  }

  /** A worker's lines: from Docker while its container is there, else as kept. Null when there are none. */
  private async linesOf(taskId: string, after: bigint | null): Promise<Stamped[] | null> {
    const name = `${NAME_PREFIX}${taskId}`;
    const query = `stdout=1&stderr=1&timestamps=1${after === null ? "" : `&since=${sinceParam(after)}`}`;
    const answer = await this.options.engine.call("GET", `/containers/${name}/logs?${query}`, undefined, { timeoutMs: 60_000 });
    if (answer.status < 400) {
      // Another install's container of the same name is never read: names hold the task's id, made from its token.
      return stampedLines(demultiplex(answer.body));
    }
    if (answer.status !== 404) throw new DockerError(answer.status, messageOf(answer.body));
    const kept = await readFile(this.logFile(taskId), "utf8").catch(() => null);
    return kept === null ? null : stampedLines(kept);
  }

  private logFile(taskId: string): string {
    return path.join(this.options.recordsDir, `${taskId}.log`);
  }

  // --- Keeping and tidying ---

  /**
   * Keeps the log and record of every worker of this install that has ended, and removes its
   * container; kills a worker asked to stop that is still there after the grace; says a worker made
   * and never started (CREATED_GRACE_MS) failed to start, and removes it; forgets records and
   * logs older than LOGS_KEPT_MS. The tick calls it each minute; a worker's own end calls it for that
   * worker. Never throws for one worker: the others are still tidied.
   */
  async sweep(): Promise<string> {
    const tidied: string[] = [];
    for (const one of await this.listed()) {
      const taskId = one.Labels![LABELS.taskId]!;
      try {
        if (ended(one.State)) {
          if (await this.tidy(taskId)) tidied.push(taskId);
        } else if (one.State === "created") {
          // Made by a launch that never came back to start it: it never will be, and counts as a worker.
          const live = await this.inspect(taskId);
          const made = Date.parse(live?.Created ?? "");
          if (live?.State?.Status === "created" && !Number.isNaN(made) && this.now() - made > CREATED_GRACE_MS) {
            this.say("A worker that was made and never started was removed");
            await this.failedToStart(taskId, live.Config?.Labels ?? {}, new Date(made).toISOString(), "The worker was made and never started: Autopilot stopped before it could start it.");
            tidied.push(taskId);
          }
        } else {
          const asked = await this.stopAsked(taskId);
          if (asked !== null && this.now() - asked.at > STOP_GRACE_MS + 5_000 && !this.kills.has(taskId)) {
            await this.options.engine.call("POST", `/containers/${NAME_PREFIX}${taskId}/kill?signal=SIGKILL`);
          }
        }
      } catch (error) {
        this.say(`A worker could not be tidied away: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
    await this.forgetOld();
    return tidied.length === 0 ? "" : `${tidied.length} ended worker(s) removed`;
  }

  /**
   * Stops every worker of this install and tidies each away, its log and record kept, as
   * `docker compose down` and `stop` ask before the API stops, and an upgrade's recreation of it
   * (docker-compose.yml, pre_stop): a worker left on the install's network keeps Compose from
   * removing the network, and one left mounting the saves keeps `down -v` from deleting them.
   *
   * It is the install's stop, not a person's: the install is marked as stopping first, so that the
   * API holds what it is handed meanwhile for its next start (installStopping), and each worker is
   * marked as stopped by the install (INSTALL_STOP_CODE), unless a person asked it to stop already.
   * Its run then goes on by itself once Autopilot is back, from its saves (restart.ts). Each is sent
   * SIGTERM, and SIGKILL after the grace, all at once; a worker started while they stop is stopped
   * too. A worker counts as stopped only once Docker says it has ended or is gone: one whose stop
   * failed is asked again in the next round (its mark is written once, so a person's Stop stays
   * theirs), and one that ended all the same is tidied away then. So is one whose removal failed:
   * its record was kept, and a second tidy of the same container keeps the same (stateOfLive). The
   * rounds are three at most. One still running, or not removed, after the last try is said at the end.
   * How many of those running were stopped.
   */
  async stopAll(graceMs: number = STOP_GRACE_MS): Promise<number> {
    await mkdir(this.options.recordsDir, { recursive: true });
    await writeFile(this.stoppingFile(), new Date(this.now()).toISOString(), "utf8");
    const seconds = Math.max(0, Math.ceil(graceMs / 1000));
    const taskOf = (one: Listed) => one.Labels![LABELS.taskId]!;
    // Each running worker asked to stop, and those of them Docker has said ended or are gone.
    const asked = new Set<string>();
    const stopped = new Set<string>();
    // Each worker tidied away; and each whose tidy failed, with why, until a later one goes through.
    const tidied = new Set<string>();
    const untidy = new Map<string, unknown>();
    const tidy = async (taskId: string) => {
      try {
        if (await this.tidy(taskId)) tidied.add(taskId);
        untidy.delete(taskId);
      } catch (error) {
        untidy.set(taskId, error);
      }
    };
    // One asked whose stop failed, and that has ended since or is gone, is stopped all the same.
    const settle = (workers: readonly Listed[]) => {
      const now = new Map(workers.map((one) => [taskOf(one), one.State] as const));
      for (const taskId of asked) if (!now.has(taskId) || ended(now.get(taskId))) stopped.add(taskId);
    };
    for (let round = 0; round < 3; round++) {
      const workers = await this.listed();
      settle(workers);
      // Each one still running and not stopped is asked (again); each one ended is tidied away.
      const left = workers.filter((one) => (ended(one.State) ? !tidied.has(taskOf(one)) : !stopped.has(taskOf(one))));
      if (round > 0 && left.length === 0) break;
      await Promise.all(
        left.map(async (one) => {
          const taskId = taskOf(one);
          if (!ended(one.State)) {
            try {
              asked.add(taskId);
              if ((await this.stopAsked(taskId)) === null) await writeFile(this.stopFile(taskId), `install ${new Date(this.now()).toISOString()}`, "utf8");
              // Docker answers once the container has ended: by itself, or killed after the grace.
              const answer = await this.options.engine.call("POST", `/containers/${NAME_PREFIX}${taskId}/stop?t=${seconds}`, undefined, {
                timeoutMs: graceMs + 60_000,
              });
              if (answer.status >= 400 && answer.status !== 404) throw new DockerError(answer.status, messageOf(answer.body));
              stopped.add(taskId);
            } catch (error) {
              this.say(`A worker could not be stopped: ${error instanceof Error ? error.message : "unknown"}`);
              return;
            }
          }
          await tidy(taskId);
        }),
      );
    }
    // One whose last stop failed may have ended all the same, and one whose removal failed may go
    // now (its stop may have gone through only in the last round, and been tried once): a last
    // look, which asks none to stop again.
    const last = asked.size > stopped.size || untidy.size > 0 ? await this.listed().catch(() => null) : null;
    if (last !== null) {
      settle(last);
      const there = new Set(last.map(taskOf));
      for (const taskId of untidy.keys()) if (!there.has(taskId)) untidy.delete(taskId);
      await Promise.all(last.filter((one) => ended(one.State) && !tidied.has(taskOf(one))).map((one) => tidy(taskOf(one))));
    }
    const still = asked.size - stopped.size;
    if (still > 0) this.say(`${still} ${still === 1 ? "worker" : "workers"} could not be stopped and ${still === 1 ? "is" : "are"} still running`);
    for (const why of untidy.values()) this.say(`A worker that ended could not be removed: ${why instanceof Error ? why.message : "unknown"}`);
    return stopped.size;
  }

  /**
   * One ended worker: its log and record kept, its container removed. False when it is not ended, or gone.
   *
   * Several may tidy the same worker at once: its own end (watchEnd), the tick's sweep, and
   * `stop-workers`, which is a process of its own. So the record is kept before the mark of who
   * asked the worker to stop is taken, and the container is removed last: one that finds the
   * container still there and its mark gone finds the record (stateOfLive), and keeps the same
   * again rather than a worker that ended by itself.
   */
  private async tidy(taskId: string): Promise<boolean> {
    const live = await this.inspect(taskId);
    if (!live || !ended(live.State?.Status)) return false;
    const name = `${NAME_PREFIX}${taskId}`;
    const logs = await this.options.engine.call("GET", `/containers/${name}/logs?stdout=1&stderr=1&timestamps=1`, undefined, { timeoutMs: 120_000 });
    await mkdir(this.options.recordsDir, { recursive: true });
    if (logs.status < 400) {
      const temp = partOf(this.logFile(taskId));
      await writeFile(temp, demultiplex(logs.body), { mode: 0o600 });
      await rename(temp, this.logFile(taskId));
    }
    const labels = live.Config?.Labels ?? {};
    const state = await this.stateOfLive(live);
    await this.keep({
      taskId,
      ...(labels[LABELS.startedBy] ? { startedBy: labels[LABELS.startedBy] } : {}),
      ...(labels[LABELS.runId] ? { runId: labels[LABELS.runId] } : {}),
      ...(labels[LABELS.controlUrl] ? { controlUrl: labels[LABELS.controlUrl] } : {}),
      ...(labels[LABELS.request] ? { request: labels[LABELS.request] } : {}),
      ...(isoOrUndefined(live.Created) ? { createdAt: isoOrUndefined(live.Created) } : {}),
      stoppedAt: isoOrUndefined(live.State?.FinishedAt) ?? new Date(this.now()).toISOString(),
      stopCode: state.stopCode ?? "EssentialContainerExited",
      ...(state.stoppedReason ? { stoppedReason: state.stoppedReason } : {}),
      ...(state.containerReason ? { containerReason: state.containerReason } : {}),
      ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}),
    });
    await rm(this.stopFile(taskId), { force: true });
    const removed = await this.options.engine.call("DELETE", `/containers/${name}?force=1`);
    if (removed.status >= 400 && removed.status !== 404) throw new DockerError(removed.status, messageOf(removed.body));
    const kill = this.kills.get(taskId);
    if (kill) clearTimeout(kill);
    this.kills.delete(taskId);
    return true;
  }

  private async keep(record: WorkerRecord): Promise<void> {
    await mkdir(this.options.recordsDir, { recursive: true });
    const file = path.join(this.options.recordsDir, `${record.taskId}.json`);
    const temp = partOf(file);
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
    await rename(temp, file);
  }

  private async record(taskId: string): Promise<WorkerRecord | null> {
    if (!TASK_ID.test(taskId)) return null;
    const text = await readFile(path.join(this.options.recordsDir, `${taskId}.json`), "utf8").catch(() => null);
    if (text === null) return null;
    try {
      const record = JSON.parse(text) as WorkerRecord;
      return record.taskId === taskId && typeof record.stoppedAt === "string" ? record : null;
    } catch {
      return null;
    }
  }

  private async records(): Promise<WorkerRecord[]> {
    const files = await readdir(this.options.recordsDir).catch(() => [] as string[]);
    const records: WorkerRecord[] = [];
    for (const file of files) {
      const id = file.endsWith(".json") ? file.slice(0, -".json".length) : "";
      const record = TASK_ID.test(id) ? await this.record(id) : null;
      if (record) records.push(record);
    }
    return records;
  }

  private remembered(record: WorkerRecord): boolean {
    return this.now() - Date.parse(record.stoppedAt) < STOPPED_REMEMBERED_MS;
  }

  private async forgetOld(): Promise<void> {
    const files = await readdir(this.options.recordsDir).catch(() => [] as string[]);
    for (const file of files) {
      const full = path.join(this.options.recordsDir, file);
      const info = await stat(full).catch(() => null);
      if (info && this.now() - info.mtimeMs > LOGS_KEPT_MS) await rm(full, { force: true });
    }
  }

  private async stateOfLive(live: Inspected): Promise<TaskState> {
    const labels = live.Config?.Labels ?? {};
    const state = live.State ?? {};
    const base: TaskState = {
      lastStatus: statusOf(state.Status),
      ...(labels[LABELS.runId] ? { runId: labels[LABELS.runId] } : {}),
      ...(labels[LABELS.controlUrl] ? { controlUrl: labels[LABELS.controlUrl] } : {}),
    };
    const taskId = labels[LABELS.taskId] ?? "";
    const asked = await this.stopAsked(taskId);
    // Asked to stop and not ended yet: ECS gives the stop code from the moment it is asked, and so
    // does this, so that the worker's own report of its stop is read as who stopped it.
    if (!ended(state.Status)) return asked ? { ...base, ...stopOf(asked) } : base;
    // Ended, with no mark of who asked it to stop: another may be tidying it away at this moment
    // (tidy), and has kept its record and taken the mark with it, or a tidy kept it and could not
    // remove it. What was kept of this very container is its last word: who stopped it, which the
    // missing mark alone would say was nobody, and how it ended. A container whose removal failed
    // is left dead, with the removal's error as its own, which is not why the worker ended.
    const kept = asked ? null : await this.keptOf(live);
    if (kept) return { ...this.stateOfRecord(kept), ...base };
    return {
      ...base,
      ...(asked ? stopOf(asked) : { stopCode: "EssentialContainerExited", stoppedReason: "Essential container in task exited" }),
      ...(state.OOMKilled ? { containerReason: "OutOfMemoryError: Container killed due to memory usage" } : state.Error ? { containerReason: state.Error } : {}),
      ...(typeof state.ExitCode === "number" ? { exitCode: state.ExitCode } : {}),
    };
  }

  /** The record kept of this very container, if one was: the same worker, made at the same time. */
  private async keptOf(live: Inspected): Promise<WorkerRecord | null> {
    const made = isoOrUndefined(live.Created);
    const record = made ? await this.record(live.Config?.Labels?.[LABELS.taskId] ?? "") : null;
    return record && record.createdAt === made ? record : null;
  }

  private stateOfRecord(record: WorkerRecord): TaskState {
    return {
      lastStatus: "STOPPED",
      stopCode: record.stopCode,
      ...(record.stoppedReason ? { stoppedReason: record.stoppedReason } : {}),
      ...(record.containerReason ? { containerReason: record.containerReason } : {}),
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
      ...(record.runId ? { runId: record.runId } : {}),
      ...(record.controlUrl ? { controlUrl: record.controlUrl } : {}),
    };
  }
}

/**
 * A file's next version, written beside it and then renamed over it. Each writer has its own: the
 * worker's own end, the tick's sweep and `docker compose down` may tidy the same worker at once.
 */
const partOf = (file: string) => `${file}.${randomBytes(6).toString("hex")}.part`;

function messageOf(body: Buffer): string {
  const text = body.toString("utf8");
  try {
    const value = JSON.parse(text) as { message?: unknown };
    if (typeof value.message === "string") return value.message;
  } catch {
    // Not JSON: the text itself.
  }
  return text.trim();
}
