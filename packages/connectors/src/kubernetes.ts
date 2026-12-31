import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:https";
import path from "node:path";
import { startedByFor, startedByForTask } from "@autopilot/core";
import { LaunchConflict, type TaskState, type TaskSummary } from "./aws";
import type { LogLine as RunLogLine, LogPage } from "./cloudwatch-logs";
import type { LogLine as SearchLine, LogSearch, LogSearchResult } from "./aws-readonly";
import { LOGS_KEPT_MS, STOPPED_REMEMBERED_MS, nanosOf, type WorkerRecord } from "./docker";
import { lineMatcher } from "./log-filter";
import type { StopOutcome, WorkerTask } from "./worker-tasks";

/**
 * The runner for an install on Kubernetes (the Helm chart, deploy/helm/autopilot): each run is
 * one Job in the API's own namespace, created through the Kubernetes API with the API pod's own
 * service account. It answers what ECS, its task-stopping and CloudWatch Logs answer elsewhere,
 * in their shapes, as the Docker runner does (docker.ts), so the control function works unchanged:
 *
 * - A worker gets the environment an ECS task gets: what the launch passes in, the worker secret's
 *   values and the MCP servers' tokens (read at each launch), and the shared "saves" claim where
 *   ECS mounts the shared file system, when the install has one. It calls the API at its address
 *   inside the cluster (its Service).
 * - No key is written into a Job or its pod, which anyone who may read them in the namespace can
 *   read (Kubernetes' own `view` role may, and it may not read Secrets). Every value of the
 *   environment but a few plain ones (PLAIN) is put in a Secret made for that one worker, named
 *   as its Job, which the container reads by reference. The Job is made suspended, so it makes no
 *   pod; the Secret is made owned by it, so Kubernetes removes it with the Job, whoever deletes
 *   the Job (Stop, the tidying below, the Job's time-to-live); then the Job is let go. A launch that
 *   stops half way leaves a suspended Job, which a launch sent again finishes, and which the tidying
 *   removes, with its Secret, after LAUNCH_GRACE_MS. The API may create a Secret, never read one.
 * - The Job and its pod carry two labels, the install and the task id; what it was started for,
 *   the run's id and the launch itself are annotations. Only Jobs with this install's label are
 *   listed, stopped or read. Worker pods get no service account token: they never call Kubernetes.
 * - A Job's name comes from the launch's client token: a launch sent twice starts one Job, and a
 *   different launch under the same token is refused (LaunchConflict), as ECS does.
 * - `backoffLimit: 0`, as a task is never started again by ECS, and no `activeDeadlineSeconds`:
 *   a run has no time limit. `ttlSecondsAfterFinished` removes a finished Job Kubernetes still
 *   holds, should the API not have tidied it.
 * - When a Job ends, the API's minute tidies it (sweep): its pod's log and a short record of how
 *   it ended are kept on the data volume, and the Job is deleted. ECS remembers a stopped task for
 *   about an hour, and so does this; the log is kept for 30 days, where CloudWatch keeps it.
 * - Stop deletes the Job, its pod and its Secret after it (Background propagation): the worker hears
 *   SIGTERM and has its pod's grace, 30 seconds, as on ECS. Its log is read until the pod is gone.
 *
 * Nothing here is used on AWS or on Docker.
 */

/** How often a stopping worker's log is read again, until its pod is gone. */
export const STOP_POLL_MS = 2_000;
/** How long a stopping worker's log is followed at most: its grace and some. */
export const STOP_FOLLOW_MS = 2 * 60_000;
/** A worker whose image cannot be pulled this long after it was made failed to start, as ECS says. */
export const PULL_GRACE_MS = 5 * 60_000;
/** How long Kubernetes keeps a finished Job the API did not tidy. */
export const JOB_TTL_SECONDS = 3_600;
/** A Job still held this long after it was made is a launch that stopped half way: it failed to start. */
export const LAUNCH_GRACE_MS = 5 * 60_000;
/**
 * The only values of a worker's environment written into its Job as they are: what the runner sets
 * itself, and what the Job's annotations say anyway. Every other value is in the worker's Secret.
 */
const PLAIN = new Set(["AUTOPILOT_RUNTIME", "AUTOPILOT_SHARED_DIR", "AUTOPILOT_RUN_ID", "AUTOPILOT_CONTROL_URL"]);
/** Lines read at most in one read of a worker's log: as many as three CloudWatch pages. */
const PAGE_LINES = 3_000;
/** Lines a search finds at most. */
const SEARCH_LINES = 20_000;

const TASK_ID = /^[0-9a-f]{32}$/;
const NAME_PREFIX = "autopilot-worker-";
const STREAM_PREFIX = "run/worker/";
const CONTAINER = "worker";

/** On the Job and its pod: what lists and selects them. Label values are short and plain. */
export const KUBE_LABELS = {
  install: "autopilot.install",
  taskId: "autopilot.task-id",
} as const;

/** On the Job and its pod: what they were started for, which no label value could hold. */
export const KUBE_NOTES = {
  startedBy: "autopilot.started-by",
  runId: "autopilot.run-id",
  controlUrl: "autopilot.control-url",
  request: "autopilot.request",
} as const;

/** Reasons a worker's container waits that never pass by themselves: it failed to start. */
const NEVER_STARTS = new Set(["ErrImageNeverPull", "InvalidImageName", "CreateContainerConfigError", "CreateContainerError"]);
/** Reasons that may pass (a registry that answers again): failed to start after PULL_GRACE_MS. */
const MAY_START = new Set(["ErrImagePull", "ImagePullBackOff"]);

export interface KubeAnswer {
  status: number;
  body: Buffer;
}

/** The Kubernetes API, as the runner calls it. InClusterKube speaks it from a pod; tests give a stand-in. */
export interface KubeLike {
  call(method: string, path: string, body?: unknown, options?: { timeoutMs?: number }): Promise<KubeAnswer>;
}

/** Where a pod finds its service account: its token, the cluster's certificate and its namespace. */
export const SERVICE_ACCOUNT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
/** A service account token is rotated by the kubelet: it is read again this often. */
const TOKEN_READ_MS = 60_000;

/** What a body is sent as: Kubernetes takes a change to an object (PATCH) as a JSON merge patch. */
export const contentTypeOf = (method: string): string => (method === "PATCH" ? "application/merge-patch+json" : "application/json");

/**
 * The Kubernetes API from inside a pod, as client libraries reach it "in cluster": plain HTTPS to
 * KUBERNETES_SERVICE_HOST, the cluster's certificate, and the pod's service account token.
 */
export class InClusterKube implements KubeLike {
  private token: { value: string; at: number } | null = null;
  private readonly ca: Buffer;

  constructor(
    private readonly options: { host: string; port: number; dir?: string; now?: () => number },
  ) {
    this.ca = readFileSync(path.join(options.dir ?? SERVICE_ACCOUNT_DIR, "ca.crt"));
  }

  /** From the variables Kubernetes sets in every pod. Throws, plainly, outside a cluster. */
  static fromEnv(env: NodeJS.ProcessEnv, dir = SERVICE_ACCOUNT_DIR): InClusterKube {
    const host = (env.KUBERNETES_SERVICE_HOST ?? "").trim();
    const port = Number((env.KUBERNETES_SERVICE_PORT ?? "").trim() || "443");
    if (host === "") throw new Error("AUTOPILOT_RUNTIME=kubernetes runs inside a Kubernetes cluster: KUBERNETES_SERVICE_HOST is not set");
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error("KUBERNETES_SERVICE_PORT is not a port");
    return new InClusterKube({ host: host.replace(/^\[|\]$/g, ""), port, dir });
  }

  private bearer(): string {
    const now = (this.options.now ?? Date.now)();
    if (this.token && now - this.token.at < TOKEN_READ_MS) return this.token.value;
    const value = readFileSync(path.join(this.options.dir ?? SERVICE_ACCOUNT_DIR, "token"), "utf8").trim();
    this.token = { value, at: now };
    return value;
  }

  call(method: string, apiPath: string, body?: unknown, options: { timeoutMs?: number } = {}): Promise<KubeAnswer> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const token = this.bearer();
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
      const sent = request(
        {
          host: this.options.host,
          port: this.options.port,
          method,
          path: apiPath,
          ca: this.ca,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, */*",
            ...(payload ? { "content-type": contentTypeOf(method), "content-length": String(payload.length) } : {}),
          },
          timeout: timeoutMs,
        },
        (answer) => {
          const chunks: Buffer[] = [];
          answer.on("data", (chunk: Buffer) => chunks.push(chunk));
          answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks) }));
          answer.on("error", reject);
        },
      );
      sent.on("timeout", () => sent.destroy(Object.assign(new Error("Kubernetes did not answer in time"), { name: "TimeoutError" })));
      sent.on("error", reject);
      sent.end(payload);
    });
  }
}

/** The namespace this pod runs in, as its service account says. Null when it cannot be read. */
export function podNamespace(dir = SERVICE_ACCOUNT_DIR): string | null {
  try {
    const value = readFileSync(path.join(dir, "namespace"), "utf8").trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

/** Kubernetes refused or failed a call: its status and its own message. */
export class KubeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Kubernetes answered ${status}: ${message.slice(0, 300)}`);
    this.name = "KubeError";
  }
}

/** What the install adds to each worker's pod (values.yaml, worker): where it may run, and how. */
export interface WorkerPodExtras {
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
  affinity?: Record<string, unknown>;
  imagePullSecrets?: { name: string }[];
  priorityClassName?: string;
}

export interface KubernetesRunnerOptions {
  api: KubeLike;
  /** The API's own namespace: every Job is made there. */
  namespace: string;
  /** The worker image, such as ghcr.io/example/autopilot-worker:0.1.0. */
  image: string;
  pullPolicy?: "Always" | "IfNotPresent" | "Never";
  /** Tells this install's Jobs from any other's in the same namespace: a label value. */
  install: string;
  /** The ReadWriteMany claim mounted as the shared file system ("saves"). Left out: runs save nothing between workers. */
  savesClaim?: string;
  /** Where a worker sees it: AUTOPILOT_SHARED_DIR. */
  savesPath?: string;
  /** The worker's container's requests and limits, as Kubernetes takes them. */
  resources?: Record<string, Record<string, string>>;
  pod?: WorkerPodExtras;
  /** JOB_TTL_SECONDS. */
  ttlSeconds?: number;
  /** Where ended workers' records and logs are kept, on the data volume. */
  recordsDir: string;
  /** The worker secret's values and the MCP servers' tokens, read at each launch. Never written down. */
  workerEnvironment: () => Promise<Record<string, string>>;
  /**
   * The API's address as the launch names it (the public one, what the function calls its own) and
   * as a worker reaches it inside the cluster (its Service): a worker is given the second.
   */
  controlAddress?: { public: string; service: string };
  /** Follows a stopped worker's log until its pod is gone. Left out: on; tests turn it off. */
  watch?: boolean;
  /** STOP_POLL_MS. Tests make it short. */
  stopPollMs?: number;
  now?: () => number;
  /** One line about what happened, for the API's own log. Never a value. */
  say?: (line: string) => void;
}

interface Meta {
  name?: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  creationTimestamp?: string;
  deletionTimestamp?: string;
}

interface Condition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface Job {
  metadata?: Meta;
  /** Held: made, its keys not yet handed over, and so no pod. */
  spec?: { suspend?: boolean };
  status?: { conditions?: Condition[]; active?: number; succeeded?: number; failed?: number; completionTime?: string };
}

interface ContainerState {
  waiting?: { reason?: string; message?: string };
  running?: { startedAt?: string };
  terminated?: { exitCode?: number; reason?: string; message?: string; finishedAt?: string };
}

export interface Pod {
  metadata?: Meta;
  status?: { phase?: string; reason?: string; message?: string; containerStatuses?: { name?: string; state?: ContainerState }[] };
}

/** What a stop leaves on the data volume until the worker's record takes its place. */
interface StopMark {
  at: string;
  startedBy?: string;
  runId?: string;
  controlUrl?: string;
  request?: string;
  createdAt?: string;
}

interface Stamped {
  nanos: bigint;
  message: string;
}

const isoOrUndefined = (value: string | undefined) => (value && !Number.isNaN(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : undefined);
const msOf = (nanos: bigint) => Number(nanos / 1_000_000n);

/** Lines of "<time> <message>", as Kubernetes gives them with timestamps and as they are kept. */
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

const CONDITION_ENDS = new Set(["Complete", "Failed", "SuccessCriteriaMet", "FailureTarget"]);

/** Whether a Job has ended: a condition that says so, or its one pod done. */
export function jobEnded(job: Job): boolean {
  if ((job.status?.conditions ?? []).some((one) => one.status === "True" && CONDITION_ENDS.has(one.type ?? ""))) return true;
  return (job.status?.succeeded ?? 0) > 0 || (job.status?.failed ?? 0) > 0;
}

const podEnded = (pod: Pod | null) => pod?.status?.phase === "Succeeded" || pod?.status?.phase === "Failed";
const containerOf = (pod: Pod | null) => pod?.status?.containerStatuses?.find((one) => one.name === CONTAINER) ?? pod?.status?.containerStatuses?.[0];

/** A label selector for this install, and for one task when given. */
const selector = (install: string, taskId?: string) =>
  encodeURIComponent([`${KUBE_LABELS.install}=${install}`, ...(taskId ? [`${KUBE_LABELS.taskId}=${taskId}`] : [])].join(","));

export class KubernetesRunner {
  private readonly now: () => number;
  private readonly say: (line: string) => void;
  private readonly savesPath: string;
  /** Stopped workers whose log is being followed, by task id. */
  private readonly following = new Set<string>();

  constructor(private readonly options: KubernetesRunnerOptions) {
    this.now = options.now ?? Date.now;
    this.say = options.say ?? (() => undefined);
    this.savesPath = options.savesPath ?? "/mnt/autopilot";
  }

  /** What a task's ARN is here: an id in ECS's place, of which the last part is the task's id. */
  static arnOf(taskId: string): string {
    return `kubernetes:task/${taskId}`;
  }

  private static idOf(arnOrId: string): string {
    return arnOrId.split("/").pop() ?? "";
  }

  private get jobsPath(): string {
    return `/apis/batch/v1/namespaces/${encodeURIComponent(this.options.namespace)}/jobs`;
  }

  private get podsPath(): string {
    return `/api/v1/namespaces/${encodeURIComponent(this.options.namespace)}/pods`;
  }

  private get secretsPath(): string {
    return `/api/v1/namespaces/${encodeURIComponent(this.options.namespace)}/secrets`;
  }

  private async json<T>(method: string, apiPath: string, body?: unknown, ok: readonly number[] = []): Promise<{ status: number; value: T | null }> {
    const answer = await this.options.api.call(method, apiPath, body);
    if (answer.status >= 400 && !ok.includes(answer.status)) throw new KubeError(answer.status, messageOf(answer.body));
    const text = answer.body.toString("utf8");
    return { status: answer.status, value: answer.status >= 400 || text.trim() === "" ? null : (JSON.parse(text) as T) };
  }

  private mine(meta: Meta | undefined): boolean {
    return meta?.labels?.[KUBE_LABELS.install] === this.options.install && TASK_ID.test(meta.labels[KUBE_LABELS.taskId] ?? "");
  }

  /** This install's Jobs, of every state. */
  private async jobs(): Promise<Job[]> {
    const { value } = await this.json<{ items?: Job[] }>("GET", `${this.jobsPath}?labelSelector=${selector(this.options.install)}`);
    return (value?.items ?? []).filter((job) => this.mine(job.metadata));
  }

  /** This install's worker pods, by task id: the newest of each. */
  private async pods(taskId?: string): Promise<Map<string, Pod>> {
    const { value } = await this.json<{ items?: Pod[] }>("GET", `${this.podsPath}?labelSelector=${selector(this.options.install, taskId)}`);
    const byTask = new Map<string, Pod>();
    for (const pod of value?.items ?? []) {
      if (!this.mine(pod.metadata)) continue;
      const id = pod.metadata!.labels![KUBE_LABELS.taskId]!;
      const there = byTask.get(id);
      if (!there || (pod.metadata?.creationTimestamp ?? "") > (there.metadata?.creationTimestamp ?? "")) byTask.set(id, pod);
    }
    return byTask;
  }

  private async podOf(taskId: string): Promise<Pod | null> {
    return (await this.pods(taskId)).get(taskId) ?? null;
  }

  /** One of this install's Jobs by its task id. Null when there is none. */
  private async job(taskId: string): Promise<Job | null> {
    if (!TASK_ID.test(taskId)) return null;
    const { status, value } = await this.json<Job>("GET", `${this.jobsPath}/${NAME_PREFIX}${taskId}`, undefined, [404]);
    if (status === 404 || !value || !this.mine(value.metadata)) return null;
    return value;
  }

  private stopping(job: Job | null, pod: Pod | null, mark: StopMark | null): boolean {
    return mark !== null || Boolean(job?.metadata?.deletionTimestamp) || (job === null && pod !== null);
  }

  // --- What ECS answers: the launcher ---

  /** Workers running or about to: not ended, and not asked to stop (ECS counts those it means to run). */
  async countRunning(): Promise<number> {
    const jobs = await this.jobs();
    const marks = await this.marks();
    return jobs.filter((job) => !jobEnded(job) && !job.metadata?.deletionTimestamp && !marks.has(job.metadata!.labels![KUBE_LABELS.taskId]!)).length;
  }

  /** Running workers started for this ticket. */
  async findForIssue(issueKey: string): Promise<string[]> {
    const startedBy = startedByFor(issueKey);
    return (await this.jobs())
      .filter((job) => !jobEnded(job) && job.metadata?.annotations?.[KUBE_NOTES.startedBy] === startedBy)
      .map((job) => KubernetesRunner.arnOf(job.metadata!.labels![KUBE_LABELS.taskId]!));
  }

  /** Null when the worker is not known: never started, or ended more than an hour ago. */
  async describe(taskArn: string): Promise<TaskState | null> {
    const taskId = KubernetesRunner.idOf(taskArn);
    if (!TASK_ID.test(taskId)) return null;
    const job = await this.job(taskId);
    // Once its Job is gone, a kept record is the worker's last word: its pod may linger a moment.
    const record = job ? null : await this.record(taskId);
    if (record) return this.remembered(record) ? this.stateOfRecord(record) : null;
    const pod = await this.podOf(taskId);
    if (job || pod) {
      const mark = await this.stopMark(taskId);
      const state = this.stateOf(job, pod, mark);
      // Ended, its Job not gone yet, and no mark of a Stop: what was kept of this very Job is its last word (tidy).
      const kept = state.lastStatus === "STOPPED" && !mark ? await this.keptOf(taskId, job) : null;
      return kept ? this.stateOfRecord(kept) : state;
    }
    return this.settleStop(taskId).then((kept) => (kept ? this.stateOfRecord(kept) : null));
  }

  async recentTasks(): Promise<TaskSummary[]> {
    const summaries: TaskSummary[] = [];
    const seen = new Set<string>();
    const pods = await this.pods();
    const marks = await this.marks();
    const live: { taskId: string; job: Job | null; pod: Pod | null }[] = (await this.jobs()).map((job) => {
      const taskId = job.metadata!.labels![KUBE_LABELS.taskId]!;
      return { taskId, job, pod: pods.get(taskId) ?? null };
    });
    // A stopped worker's pod outlives its Job for its grace; one with a record has said its last word.
    const recorded = new Set((await this.records()).map((record) => record.taskId));
    for (const [taskId, pod] of pods) if (!live.some((one) => one.taskId === taskId) && !recorded.has(taskId)) live.push({ taskId, job: null, pod });
    for (const { taskId, job, pod } of live) {
      seen.add(taskId);
      const meta = job?.metadata ?? pod?.metadata ?? {};
      const byJob = this.stateOf(job, pod, marks.get(taskId) ?? null);
      // Ended, its Job not gone yet, and no mark of a Stop: as describe says it.
      const kept = byJob.lastStatus === "STOPPED" && !marks.has(taskId) ? await this.keptOf(taskId, job) : null;
      const state = kept ? this.stateOfRecord(kept) : byJob;
      const stoppedAt = state.lastStatus === "STOPPED" ? (kept?.stoppedAt ?? this.endedAt(job, pod)) : undefined;
      summaries.push({
        taskId,
        ...(meta.annotations?.[KUBE_NOTES.startedBy] ? { startedBy: meta.annotations[KUBE_NOTES.startedBy] } : {}),
        ...(isoOrUndefined(meta.creationTimestamp) ? { createdAt: isoOrUndefined(meta.creationTimestamp) } : {}),
        ...(stoppedAt ? { stoppedAt } : {}),
        ...state,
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
   * Starts one worker. The same client token always names the same Job: the very same launch
   * again answers with it, a different one is a LaunchConflict, as ECS answers.
   */
  async launch(
    input: ({ issueKey: string } | { task: string }) & { clientToken: string; environment: Record<string, string> },
  ): Promise<string> {
    const taskId = createHash("sha256").update(input.clientToken).digest("hex").slice(0, 32);
    const arn = KubernetesRunner.arnOf(taskId);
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
      AUTOPILOT_RUNTIME: "kubernetes",
      ...(this.options.savesClaim ? { AUTOPILOT_SHARED_DIR: this.savesPath } : {}),
    };
    if (control && environment.AUTOPILOT_CONTROL_URL?.replace(/\/+$/, "") === control.public.replace(/\/+$/, "")) {
      environment.AUTOPILOT_CONTROL_URL = control.service;
    }
    const labels = { [KUBE_LABELS.install]: this.options.install, [KUBE_LABELS.taskId]: taskId };
    const annotations: Record<string, string> = {
      [KUBE_NOTES.startedBy]: startedBy,
      [KUBE_NOTES.request]: asked,
      ...(given.AUTOPILOT_RUN_ID ? { [KUBE_NOTES.runId]: given.AUTOPILOT_RUN_ID } : {}),
      ...(given.AUTOPILOT_CONTROL_URL ? { [KUBE_NOTES.controlUrl]: given.AUTOPILOT_CONTROL_URL } : {}),
    };
    const name = `${NAME_PREFIX}${taskId}`;
    const pod = this.options.pod ?? {};
    // The keys, and whatever may be one: in the worker's own Secret, named here by reference only.
    const sealed = Object.entries(environment).filter(([envName]) => !PLAIN.has(envName));
    const env = Object.entries(environment).map(([envName, value]) =>
      PLAIN.has(envName) ? { name: envName, value } : { name: envName, valueFrom: { secretKeyRef: { name, key: envName } } },
    );
    const spec = {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: { name, labels, annotations },
      spec: {
        // Held until its Secret is there: it makes no pod, so no worker starts without its keys.
        ...(sealed.length > 0 ? { suspend: true } : {}),
        // A task is never started again by ECS, nor is a worker here: a run that loses its worker
        // goes on in a new one, from its saves, when Autopilot starts it again.
        backoffLimit: 0,
        ttlSecondsAfterFinished: this.options.ttlSeconds ?? JOB_TTL_SECONDS,
        // No activeDeadlineSeconds: a run has no time limit.
        template: {
          metadata: { labels, annotations },
          spec: {
            restartPolicy: "Never",
            // The worker never calls Kubernetes: it gets no token to.
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            terminationGracePeriodSeconds: 30,
            ...(pod.nodeSelector ? { nodeSelector: pod.nodeSelector } : {}),
            ...(pod.tolerations ? { tolerations: pod.tolerations } : {}),
            ...(pod.affinity ? { affinity: pod.affinity } : {}),
            ...(pod.imagePullSecrets && pod.imagePullSecrets.length > 0 ? { imagePullSecrets: pod.imagePullSecrets } : {}),
            ...(pod.priorityClassName ? { priorityClassName: pod.priorityClassName } : {}),
            containers: [
              {
                name: CONTAINER,
                image: this.options.image,
                imagePullPolicy: this.options.pullPolicy ?? "IfNotPresent",
                env,
                ...(this.options.resources ? { resources: this.options.resources } : {}),
                ...(this.options.savesClaim ? { volumeMounts: [{ name: "saves", mountPath: this.savesPath }] } : {}),
              },
            ],
            ...(this.options.savesClaim ? { volumes: [{ name: "saves", persistentVolumeClaim: { claimName: this.options.savesClaim } }] } : {}),
          },
        },
      },
    };
    const made = await this.options.api.call("POST", this.jobsPath, spec);
    let job: Job | null;
    if (made.status === 409) {
      job = await this.job(taskId);
      if (job?.metadata?.annotations?.[KUBE_NOTES.request] !== asked) throw new LaunchConflict([arn]);
      // Let go already, or made by an earlier version, with its values in it: nothing to hand over.
      if (job.spec?.suspend !== true) return arn;
    } else if (made.status >= 400) {
      throw new KubeError(made.status, messageOf(made.body));
    } else {
      const text = made.body.toString("utf8");
      job = text.trim() === "" ? null : (JSON.parse(text) as Job);
    }
    if (sealed.length > 0) await this.handOver(name, job?.metadata?.uid, labels, sealed);
    return arn;
  }

  /**
   * Makes a held Job's Secret, owned by the Job, then lets the Job go. Made already (this launch
   * sent before): it is there, and the Job is let go. Throws when either is refused: the Job stays
   * held, a launch sent again finishes it, and the tidying removes it after LAUNCH_GRACE_MS.
   */
  private async handOver(name: string, uid: string | undefined, labels: Record<string, string>, sealed: [string, string][]): Promise<void> {
    if (!uid) throw new KubeError(500, `Kubernetes did not say which Job ${name} is`);
    const secret = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: {
        name,
        labels,
        // Owned by the Job: Kubernetes removes it with the Job, and removes it at once if the Job is gone already.
        ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name, uid }],
      },
      type: "Opaque",
      immutable: true,
      data: Object.fromEntries(sealed.map(([key, value]) => [key, Buffer.from(value, "utf8").toString("base64")])),
    };
    const kept = await this.options.api.call("POST", this.secretsPath, secret);
    if (kept.status >= 400 && kept.status !== 409) throw new KubeError(kept.status, messageOf(kept.body));
    const going = await this.options.api.call("PATCH", `${this.jobsPath}/${name}`, { spec: { suspend: false } });
    if (going.status >= 400) throw new KubeError(going.status, messageOf(going.body));
  }

  // --- Stop run: what ECS's task-stopping answers ---

  /** Stop run's view of one worker. Null when it is not known. */
  async workerTask(taskId: string): Promise<WorkerTask | null> {
    if (!TASK_ID.test(taskId)) return null;
    const job = await this.job(taskId);
    const kept = job ? null : await this.record(taskId);
    const pod = kept ? null : await this.podOf(taskId);
    const mark = await this.stopMark(taskId);
    if (job || pod) {
      const meta = job?.metadata ?? pod?.metadata ?? {};
      const state = this.stateOf(job, pod, mark);
      const stoppedAt = state.lastStatus === "STOPPED" ? this.endedAt(job, pod) : undefined;
      return {
        taskId,
        lastStatus: state.lastStatus,
        desiredStatus: this.stopping(job, pod, mark) ? "STOPPED" : "RUNNING",
        tagged: true,
        ...(meta.annotations?.[KUBE_NOTES.startedBy] ? { startedBy: meta.annotations[KUBE_NOTES.startedBy] } : {}),
        ...(meta.annotations?.[KUBE_NOTES.runId] ? { runId: meta.annotations[KUBE_NOTES.runId] } : {}),
        ...(stoppedAt ? { stoppedAt } : {}),
      };
    }
    const record = kept ?? (await this.settleStop(taskId));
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

  /** Stops a run's worker, after checking that it is this install's and the run's: its Job is deleted. */
  async stopRun(taskId: string, runId: string, _reason: string): Promise<StopOutcome> {
    const task = await this.workerTask(taskId);
    if (!task) return { kind: "over", task: null };
    if (!task.startedBy?.startsWith("autopilot/")) return { kind: "refused", why: "not_autopilot" };
    if (task.runId !== runId) return { kind: "refused", why: "other_run" };
    if (task.lastStatus === "STOPPED") return { kind: "over", task };
    if (task.desiredStatus === "STOPPED") return { kind: "stopping", task };
    const job = await this.job(taskId);
    const notes = job?.metadata?.annotations ?? {};
    const mark: StopMark = {
      at: new Date(this.now()).toISOString(),
      ...(notes[KUBE_NOTES.startedBy] ? { startedBy: notes[KUBE_NOTES.startedBy] } : {}),
      ...(notes[KUBE_NOTES.runId] ? { runId: notes[KUBE_NOTES.runId] } : {}),
      ...(notes[KUBE_NOTES.controlUrl] ? { controlUrl: notes[KUBE_NOTES.controlUrl] } : {}),
      ...(notes[KUBE_NOTES.request] ? { request: notes[KUBE_NOTES.request] } : {}),
      ...(isoOrUndefined(job?.metadata?.creationTimestamp) ? { createdAt: isoOrUndefined(job?.metadata?.creationTimestamp) } : {}),
    };
    await mkdir(this.options.recordsDir, { recursive: true });
    await writeFile(this.stopFile(taskId), JSON.stringify(mark), { mode: 0o600 });
    await this.deleteJob(taskId);
    if (this.options.watch !== false) this.follow(taskId);
    return { kind: "stopped", task };
  }

  private async deleteJob(taskId: string): Promise<void> {
    const gone = await this.options.api.call("DELETE", `${this.jobsPath}/${NAME_PREFIX}${taskId}?propagationPolicy=Background`);
    if (gone.status >= 400 && gone.status !== 404) throw new KubeError(gone.status, messageOf(gone.body));
  }

  /** Reads a stopped worker's log until its pod is gone, then keeps its record. Never throws. */
  private follow(taskId: string): void {
    if (this.following.has(taskId)) return;
    this.following.add(taskId);
    const until = this.now() + STOP_FOLLOW_MS;
    const every = this.options.stopPollMs ?? STOP_POLL_MS;
    const again = () => {
      void this.settleStop(taskId)
        .catch(() => null)
        .then((record) => {
          if (record || this.now() > until) {
            this.following.delete(taskId);
            return;
          }
          setTimeout(again, every).unref?.();
        });
    };
    setTimeout(again, every).unref?.();
  }

  private stopFile(taskId: string): string {
    return path.join(this.options.recordsDir, `${taskId}.stop`);
  }

  private async stopMark(taskId: string): Promise<StopMark | null> {
    const text = await readFile(this.stopFile(taskId), "utf8").catch(() => null);
    if (text === null) return null;
    try {
      const mark = JSON.parse(text) as StopMark;
      return typeof mark.at === "string" && !Number.isNaN(Date.parse(mark.at)) ? mark : null;
    } catch {
      return null;
    }
  }

  /** Every stop asked for whose worker has no record yet, by task id. */
  private async marks(): Promise<Map<string, StopMark>> {
    const marks = new Map<string, StopMark>();
    const files = await readdir(this.options.recordsDir).catch(() => [] as string[]);
    for (const file of files) {
      const id = file.endsWith(".stop") ? file.slice(0, -".stop".length) : "";
      if (!TASK_ID.test(id)) continue;
      const mark = await this.stopMark(id);
      if (mark) marks.set(id, mark);
    }
    return marks;
  }

  /**
   * A stopped worker, as far as it has gone: while its pod is there, its log so far is kept; once
   * it is gone, its record, "stopped by user", takes the stop's place. Null while it is not gone,
   * or when no stop was asked for.
   */
  private async settleStop(taskId: string): Promise<WorkerRecord | null> {
    const mark = await this.stopMark(taskId);
    if (!mark) return null;
    const pod = await this.podOf(taskId);
    if (pod) {
      await this.keepLog(taskId, pod);
      return null;
    }
    if (await this.job(taskId)) return null;
    const record: WorkerRecord = {
      taskId,
      ...(mark.startedBy ? { startedBy: mark.startedBy } : {}),
      ...(mark.runId ? { runId: mark.runId } : {}),
      ...(mark.controlUrl ? { controlUrl: mark.controlUrl } : {}),
      ...(mark.request ? { request: mark.request } : {}),
      ...(mark.createdAt ? { createdAt: mark.createdAt } : {}),
      stoppedAt: new Date(this.now()).toISOString(),
      stopCode: "UserInitiated",
      stoppedReason: "Task stopped by user",
    };
    await this.keep(record);
    await rm(this.stopFile(taskId), { force: true });
    return record;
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
    for (const job of await this.jobs()) {
      if (job.metadata?.annotations?.[KUBE_NOTES.runId] === runId) return job.metadata.labels![KUBE_LABELS.taskId]!;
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
    for (const taskId of (await this.pods()).keys()) ids.add(taskId);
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

  /** A pod's log, whole or since a time. Null when it has none to give (its container not started, or gone). */
  private async podLog(pod: Pod, after: bigint | null, timeoutMs = 60_000): Promise<string | null> {
    const name = pod.metadata?.name;
    if (!name) return null;
    // Kubernetes takes whole seconds: the lines of that second are read again, and left out after.
    const since = after === null ? "" : `&sinceTime=${encodeURIComponent(new Date(msOf(after) - (msOf(after) % 1000)).toISOString().replace(/\.\d{3}Z$/, "Z"))}`;
    const answer = await this.options.api.call("GET", `${this.podsPath}/${encodeURIComponent(name)}/log?container=${CONTAINER}&timestamps=true${since}`, undefined, { timeoutMs });
    if (answer.status === 400 || answer.status === 404) return null;
    if (answer.status >= 400) throw new KubeError(answer.status, messageOf(answer.body));
    return answer.body.toString("utf8");
  }

  /** A worker's lines: from its pod while it is there, else as kept. Null when there are none. */
  private async linesOf(taskId: string, after: bigint | null): Promise<Stamped[] | null> {
    const pod = await this.podOf(taskId);
    const text = pod ? await this.podLog(pod, after) : null;
    if (text !== null) return stampedLines(text);
    const kept = await readFile(this.logFile(taskId), "utf8").catch(() => null);
    return kept === null ? null : stampedLines(kept);
  }

  private logFile(taskId: string): string {
    return path.join(this.options.recordsDir, `${taskId}.log`);
  }

  /** Keeps a pod's whole log so far on the data volume. False when it had none to give. */
  private async keepLog(taskId: string, pod: Pod): Promise<boolean> {
    const text = await this.podLog(pod, null, 120_000);
    if (text === null) return false;
    await mkdir(this.options.recordsDir, { recursive: true });
    const temp = `${this.logFile(taskId)}.part`;
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, this.logFile(taskId));
    return true;
  }

  // --- Keeping and tidying ---

  /**
   * Keeps the log and record of every worker of this install that has ended, and deletes its Job;
   * says a worker whose image cannot be had failed to start, as ECS does, and deletes its Job, and
   * so does a Job still held LAUNCH_GRACE_MS after it was made; settles the stops asked for; forgets records and logs older than LOGS_KEPT_MS. The tick calls
   * it each minute. Never throws for one worker: the others are still tidied.
   */
  async sweep(): Promise<string> {
    const tidied: string[] = [];
    const pods = await this.pods();
    const marks = await this.marks();
    const jobs = await this.jobs();
    for (const job of jobs) {
      const taskId = job.metadata!.labels![KUBE_LABELS.taskId]!;
      const pod = pods.get(taskId) ?? null;
      try {
        if (jobEnded(job) || podEnded(pod)) {
          await this.tidy(taskId, job, pod, marks.get(taskId) ?? null);
          tidied.push(taskId);
        } else if (marks.has(taskId)) {
          // Asked to stop, and still there: asked again.
          if (!job.metadata?.deletionTimestamp) await this.deleteJob(taskId);
        } else if (this.launchUnfinished(job)) {
          // Its keys were never handed over, and no pod was made: removed, and its Secret, if made, with it.
          this.say("A worker's launch did not finish: its job is removed");
          await this.keep({ ...this.recordBase(taskId, job, null), stoppedAt: new Date(this.now()).toISOString(), stopCode: "TaskFailedToStart", stoppedReason: "The worker could not start: its launch did not finish" });
          await this.deleteJob(taskId);
          tidied.push(taskId);
        } else {
          const why = this.startFailure(job, pod);
          if (why !== null) {
            this.say(`A worker could not start: ${why.slice(0, 200)}`);
            await this.keep({ ...this.recordBase(taskId, job, pod), stoppedAt: new Date(this.now()).toISOString(), stopCode: "TaskFailedToStart", stoppedReason: `The worker could not start: ${why.slice(0, 300)}` });
            await this.deleteJob(taskId);
            tidied.push(taskId);
          }
        }
      } catch (error) {
        this.say(`A worker could not be tidied away: ${error instanceof Error ? error.message : "unknown"}`);
      }
    }
    for (const taskId of marks.keys()) {
      if (jobs.some((job) => job.metadata!.labels![KUBE_LABELS.taskId] === taskId)) continue;
      await this.settleStop(taskId).catch((error: unknown) => this.say(`A stopped worker could not be settled: ${error instanceof Error ? error.message : "unknown"}`));
    }
    await this.forgetOld();
    return tidied.length === 0 ? "" : `${tidied.length} ended worker(s) removed`;
  }

  /** A Job still held LAUNCH_GRACE_MS after it was made: its launch stopped half way, and nothing will let it go. */
  private launchUnfinished(job: Job): boolean {
    if (job.spec?.suspend !== true || job.metadata?.deletionTimestamp) return false;
    const made = Date.parse(job.metadata?.creationTimestamp ?? "");
    return !Number.isNaN(made) && this.now() - made > LAUNCH_GRACE_MS;
  }

  /** Why a worker that has not ended will never start: its image cannot be had. Null while it may. */
  private startFailure(job: Job, pod: Pod | null): string | null {
    const waiting = containerOf(pod)?.state?.waiting;
    const reason = waiting?.reason ?? "";
    const made = Date.parse(job.metadata?.creationTimestamp ?? "");
    const late = !Number.isNaN(made) && this.now() - made > PULL_GRACE_MS;
    if (NEVER_STARTS.has(reason) || (MAY_START.has(reason) && late)) return [reason, waiting?.message].filter(Boolean).join(": ");
    return null;
  }

  private recordBase(taskId: string, job: Job | null, pod: Pod | null): Omit<WorkerRecord, "stoppedAt" | "stopCode"> {
    const meta = job?.metadata ?? pod?.metadata ?? {};
    const notes = meta.annotations ?? {};
    return {
      taskId,
      ...(notes[KUBE_NOTES.startedBy] ? { startedBy: notes[KUBE_NOTES.startedBy] } : {}),
      ...(notes[KUBE_NOTES.runId] ? { runId: notes[KUBE_NOTES.runId] } : {}),
      ...(notes[KUBE_NOTES.controlUrl] ? { controlUrl: notes[KUBE_NOTES.controlUrl] } : {}),
      ...(notes[KUBE_NOTES.request] ? { request: notes[KUBE_NOTES.request] } : {}),
      ...(isoOrUndefined(meta.creationTimestamp) ? { createdAt: isoOrUndefined(meta.creationTimestamp) } : {}),
    };
  }

  /**
   * One ended worker: its log and record kept, its Job deleted.
   *
   * The record is kept before the mark of a person's Stop is taken, and the Job is deleted last. A
   * Job found ended with no mark may so have been tidied before, its delete refused, or be tidied
   * by another at this moment: what was kept of that very Job says who stopped the worker, and the
   * same is kept again rather than a worker that ended by itself. It says how the worker ended
   * too, and when: its pod may be gone since, and the Job alone would say the pod was lost, with
   * no exit code. Only what that first tidy did not see (it came before the pod said how its
   * container ended) is taken from what is seen now.
   */
  private async tidy(taskId: string, job: Job, pod: Pod | null, mark: StopMark | null): Promise<void> {
    if (pod) await this.keepLog(taskId, pod);
    const state = this.stateOf(job, pod, mark);
    const kept = mark ? null : await this.keptOf(taskId, job);
    const stoppedReason = kept ? kept.stoppedReason : state.stoppedReason;
    const seen = kept && (kept.exitCode !== undefined || kept.containerReason !== undefined) ? kept : state;
    await this.keep({
      ...this.recordBase(taskId, job, pod),
      stoppedAt: kept?.stoppedAt ?? this.endedAt(job, pod) ?? new Date(this.now()).toISOString(),
      stopCode: kept?.stopCode ?? state.stopCode ?? "EssentialContainerExited",
      ...(stoppedReason ? { stoppedReason } : {}),
      ...(seen.containerReason ? { containerReason: seen.containerReason } : {}),
      ...(seen.exitCode !== undefined ? { exitCode: seen.exitCode } : {}),
    });
    await rm(this.stopFile(taskId), { force: true });
    await this.deleteJob(taskId);
  }

  private async keep(record: WorkerRecord): Promise<void> {
    await mkdir(this.options.recordsDir, { recursive: true });
    const file = path.join(this.options.recordsDir, `${record.taskId}.json`);
    await writeFile(`${file}.part`, JSON.stringify(record), { mode: 0o600 });
    await rename(`${file}.part`, file);
  }

  /** The record kept of this very Job, if one was: the same worker, made at the same time. */
  private async keptOf(taskId: string, job: Job | null): Promise<WorkerRecord | null> {
    const made = isoOrUndefined(job?.metadata?.creationTimestamp);
    const record = made ? await this.record(taskId) : null;
    return record && record.createdAt === made ? record : null;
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

  /** When a worker ended: its container's end, else its Job's. */
  private endedAt(job: Job | null, pod: Pod | null): string | undefined {
    const finished = isoOrUndefined(containerOf(pod)?.state?.terminated?.finishedAt);
    if (finished) return finished;
    if (job?.status?.completionTime) return isoOrUndefined(job.status.completionTime);
    const ended = (job?.status?.conditions ?? []).find((one) => one.status === "True" && CONDITION_ENDS.has(one.type ?? ""));
    return isoOrUndefined(ended?.lastTransitionTime);
  }

  /** The status ECS would give, from the Job's and its pod's. */
  private stateOf(job: Job | null, pod: Pod | null, mark: StopMark | null): TaskState {
    const notes = (job?.metadata ?? pod?.metadata)?.annotations ?? {};
    const base = {
      ...(notes[KUBE_NOTES.runId] ? { runId: notes[KUBE_NOTES.runId] } : {}),
      ...(notes[KUBE_NOTES.controlUrl] ? { controlUrl: notes[KUBE_NOTES.controlUrl] } : {}),
    };
    const ended = (job !== null && jobEnded(job)) || podEnded(pod);
    if (!ended) {
      // Asked to stop: its pod has its grace to end in.
      if (this.stopping(job, pod, mark) || pod?.metadata?.deletionTimestamp) return { lastStatus: "DEACTIVATING", ...base };
      const phase = pod?.status?.phase;
      return { lastStatus: phase === "Running" ? "RUNNING" : pod ? "PENDING" : "PROVISIONING", ...base };
    }
    const terminated = containerOf(pod)?.state?.terminated;
    const failed = (job?.status?.conditions ?? []).find((one) => one.status === "True" && (one.type === "Failed" || one.type === "FailureTarget"));
    let containerReason: string | undefined;
    if (terminated?.reason === "OOMKilled") containerReason = "OutOfMemoryError: Container killed due to memory usage";
    else if (pod?.status?.reason) containerReason = [pod.status.reason, pod.status.message].filter(Boolean).join(": ");
    else if (!pod && failed) containerReason = `The worker's pod was lost: ${[failed.reason, failed.message].filter(Boolean).join(": ")}`;
    else if (terminated?.reason && terminated.reason !== "Completed" && terminated.reason !== "Error") containerReason = terminated.reason;
    return {
      lastStatus: "STOPPED",
      stopCode: mark ? "UserInitiated" : "EssentialContainerExited",
      stoppedReason: mark ? "Task stopped by user" : "Essential container in task exited",
      ...base,
      ...(containerReason ? { containerReason } : {}),
      ...(typeof terminated?.exitCode === "number" ? { exitCode: terminated.exitCode } : {}),
    };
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
