import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InClusterKube, KUBE_LABELS, KUBE_NOTES, KubeError, KubernetesRunner, LAUNCH_GRACE_MS, PULL_GRACE_MS, contentTypeOf, jobEnded, podNamespace, type Job, type KubeAnswer, type KubeLike, type Pod } from "../src/kubernetes";

/**
 * The runner on Kubernetes (AUTOPILOT_RUNTIME=kubernetes): each run a Job in the API's namespace,
 * answering as ECS, its task-stopping and CloudWatch Logs answer. Against a stand-in of the
 * Kubernetes API that keeps Jobs and their pods in memory and answers the paths the runner calls.
 */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ap-kube-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NS = "autopilot";
const JOBS = `/apis/batch/v1/namespaces/${NS}/jobs`;
const PODS = `/api/v1/namespaces/${NS}/pods`;
const SECRETS = `/api/v1/namespaces/${NS}/secrets`;

type EnvVar = { name: string; value?: string; valueFrom?: { secretKeyRef?: { name: string; key: string } } };
type JobSpec = { suspend?: boolean; template: { metadata: { labels: Record<string, string>; annotations: Record<string, string> }; spec: { containers: { env: EnvVar[] }[] } } };

interface Made {
  job: Job & { spec?: Record<string, unknown> };
  pod: Pod | null;
  logs: string[];
  /** The worker's environment as its container started with it. Null: it has not started. */
  env: Record<string, string> | null;
}

interface KeptSecret {
  metadata: { name: string; labels?: Record<string, string>; ownerReferences?: { apiVersion: string; kind: string; name: string; uid: string }[] };
  type?: string;
  immutable?: boolean;
  data: Record<string, string>;
}

const answer = (status: number, body: unknown = {}): KubeAnswer => ({ status, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) });

/**
 * The Kubernetes API, as far as the runner uses it: Jobs, their pods, and the pods' logs; Secrets,
 * which the API's Role lets it create and nothing more; and what the cluster does by itself: a
 * suspended Job makes no pod, the kubelet starts a container only with every Secret its
 * environment names, and the garbage collector removes a Secret once its owner is gone.
 */
class StandInKube implements KubeLike {
  readonly made = new Map<string, Made>();
  readonly secrets = new Map<string, KeptSecret>();
  readonly calls: string[] = [];
  /** The next call of this method and path start answers with this, once. */
  fail: { method: string; path: string; status: number; message: string } | null = null;
  clock = Date.parse("2026-12-14T10:00:00Z");
  private uids = 0;

  private matches(labels: Record<string, string> | undefined, selector: string | null): boolean {
    if (!selector) return true;
    return selector.split(",").every((one) => {
      const [key, value] = one.split("=");
      return labels?.[key!] === value;
    });
  }

  async call(method: string, apiPath: string, body?: unknown): Promise<KubeAnswer> {
    try {
      return this.answer(method, apiPath, body);
    } finally {
      this.collect();
    }
  }

  private answer(method: string, apiPath: string, body?: unknown): KubeAnswer {
    const url = new URL(apiPath, "http://kube");
    this.calls.push(`${method} ${url.pathname}${url.searchParams.get("propagationPolicy") ? `?propagationPolicy=${url.searchParams.get("propagationPolicy")}` : ""}`);
    if (this.fail && this.fail.method === method && url.pathname.startsWith(this.fail.path)) {
      const failed = this.fail;
      this.fail = null;
      return answer(failed.status, { kind: "Status", message: failed.message });
    }
    const selector = url.searchParams.get("labelSelector");
    if (url.pathname === JOBS && method === "POST") {
      const job = structuredClone(body) as Made["job"] & { spec: JobSpec };
      const name = job.metadata!.name!;
      if (this.made.has(name)) return answer(409, { kind: "Status", message: `jobs.batch "${name}" already exists` });
      const one: Made = { job: { ...job, metadata: { ...job.metadata, uid: `uid-${++this.uids}`, creationTimestamp: new Date(this.clock).toISOString() }, status: {} }, pod: null, logs: [], env: null };
      this.made.set(name, one);
      // A suspended Job makes no pod until it is let go.
      if (job.spec.suspend !== true) this.place(one);
      return answer(201, one.job);
    }
    if (url.pathname === JOBS && method === "GET") {
      return answer(200, { items: [...this.made.values()].filter((one) => one.job.metadata?.name && this.jobThere(one) && this.matches(one.job.metadata.labels, selector)).map((one) => one.job) });
    }
    if (url.pathname.startsWith(`${JOBS}/`)) {
      const one = this.made.get(url.pathname.slice(JOBS.length + 1));
      if (!one || !this.jobThere(one)) return answer(404, { kind: "Status", message: "not found" });
      if (method === "GET") return answer(200, one.job);
      if (method === "PATCH") {
        const change = body as { spec?: { suspend?: boolean } };
        const spec = one.job.spec as JobSpec;
        expect(Object.keys(change)).toEqual(["spec"]);
        if (change.spec?.suspend === false && spec.suspend === true) {
          one.job = { ...one.job, spec: { ...spec, suspend: false } };
          this.place(one);
        }
        return answer(200, one.job);
      }
      if (method === "DELETE") {
        one.job = { ...one.job, metadata: { ...one.job.metadata, name: undefined } };
        // Background: the Job is gone at once, its pod ends in its grace.
        if (one.pod) one.pod = { ...one.pod, metadata: { ...one.pod.metadata, deletionTimestamp: new Date(this.clock).toISOString() } };
        return answer(200, { kind: "Status", status: "Success" });
      }
    }
    // The API's Role lets it create a Secret, and nothing else: never read, list or delete one.
    if (url.pathname === SECRETS && method === "POST") {
      const secret = structuredClone(body) as KeptSecret & { apiVersion: string; kind: string };
      expect(secret).toMatchObject({ apiVersion: "v1", kind: "Secret" });
      const name = secret.metadata.name;
      if (this.secrets.has(name)) return answer(409, { kind: "Status", message: `secrets "${name}" already exists` });
      this.secrets.set(name, { metadata: secret.metadata, ...(secret.type ? { type: secret.type } : {}), ...(secret.immutable !== undefined ? { immutable: secret.immutable } : {}), data: secret.data });
      return answer(201, { metadata: secret.metadata });
    }
    if (url.pathname.startsWith(SECRETS)) {
      return answer(403, { kind: "Status", message: `secrets is forbidden: User "system:serviceaccount:autopilot:autopilot" cannot ${method.toLowerCase()} resource "secrets"` });
    }
    if (url.pathname === PODS && method === "GET") {
      return answer(200, { items: [...this.made.values()].flatMap((one) => (one.pod && this.matches(one.pod.metadata?.labels, selector) ? [one.pod] : [])) });
    }
    const log = /^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/log$/.exec(url.pathname);
    if (log && method === "GET") {
      const one = [...this.made.values()].find((made) => made.pod?.metadata?.name === log[1]);
      if (!one?.pod) return answer(404, { kind: "Status", message: "pods not found" });
      if (one.pod.status?.containerStatuses?.[0]?.state?.waiting) return answer(400, { kind: "Status", message: 'container "worker" is waiting to start' });
      expect(url.searchParams.get("timestamps")).toBe("true");
      const since = url.searchParams.get("sinceTime");
      if (since) expect(since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      const from = since ? Date.parse(since) : 0;
      return answer(200, one.logs.filter((line) => Date.parse(line.slice(0, line.indexOf(" "))) >= from).map((line) => `${line}\n`).join(""));
    }
    return answer(404, { kind: "Status", message: `no route ${method} ${url.pathname}` });
  }

  private jobThere(one: Made): boolean {
    return Boolean(one.job.metadata?.name);
  }

  /**
   * The Job's pod, placed and started as the kubelet starts it: with each variable's value, or the
   * key of a Secret it names. A Secret or key that is not there: the container does not start.
   */
  private place(one: Made): void {
    const spec = one.job.spec as JobSpec;
    const name = one.job.metadata!.name!;
    const created = new Date(this.clock).toISOString();
    const env: Record<string, string> = {};
    let missing: string | null = null;
    for (const variable of spec.template.spec.containers[0]!.env) {
      const ref = variable.valueFrom?.secretKeyRef;
      if (!ref) {
        env[variable.name] = variable.value!;
        continue;
      }
      const data = this.secrets.get(ref.name)?.data[ref.key];
      if (data === undefined) missing ??= `secret "${ref.name}" not found`;
      else env[variable.name] = Buffer.from(data, "base64").toString("utf8");
    }
    const metadata = { name: `${name}-x7k2p`, labels: spec.template.metadata.labels, annotations: spec.template.metadata.annotations, creationTimestamp: created };
    one.job = { ...one.job, status: { active: 1 } };
    if (missing !== null) {
      one.pod = { metadata, status: { phase: "Pending", containerStatuses: [{ name: "worker", state: { waiting: { reason: "CreateContainerConfigError", message: missing } } }] } };
      return;
    }
    one.pod = { metadata, status: { phase: "Running", containerStatuses: [{ name: "worker", state: { running: { startedAt: created } } }] } };
    one.env = env;
    one.logs = [`${created} worker started`];
  }

  /** The garbage collector: a Secret whose owners are all gone goes too. */
  private collect(): void {
    const live = new Set([...this.made.values()].filter((one) => this.jobThere(one)).map((one) => one.job.metadata!.uid));
    for (const [name, secret] of this.secrets) {
      const owners = secret.metadata.ownerReferences ?? [];
      if (owners.length > 0 && !owners.some((owner) => live.has(owner.uid))) this.secrets.delete(name);
    }
  }

  /** The Job's time-to-live passed: Kubernetes deletes it, its pod and what it owns. */
  expire(taskId: string): void {
    const one = this.byTask(taskId);
    one.job = { ...one.job, metadata: { ...one.job.metadata, name: undefined } };
    one.pod = null;
    this.collect();
  }

  /** A Job as the runner of the published 0.1.0 made it: every value written into it, never suspended. */
  makeOld(taskId: string, annotations: Record<string, string>, env: Record<string, string>): void {
    const name = `autopilot-worker-${taskId}`;
    const labels = { [KUBE_LABELS.install]: "autopilot", [KUBE_LABELS.taskId]: taskId };
    const one: Made = {
      job: {
        metadata: { name, labels, annotations, uid: `uid-${++this.uids}`, creationTimestamp: new Date(this.clock).toISOString() },
        spec: { backoffLimit: 0, template: { metadata: { labels, annotations }, spec: { containers: [{ name: "worker", env: Object.entries(env).map(([key, value]) => ({ name: key, value })) }] } } },
        status: {},
      },
      pod: null,
      logs: [],
      env: null,
    };
    this.made.set(name, one);
    this.place(one);
  }

  byTask(taskId: string): Made {
    const one = this.made.get(`autopilot-worker-${taskId}`);
    if (!one) throw new Error(`no job for ${taskId}`);
    return one;
  }

  say(taskId: string, message: string, at = this.clock): void {
    this.byTask(taskId).logs.push(`${new Date(at).toISOString().replace("Z", "123456Z")} ${message}`);
  }

  /** The worker's container ends with this code: the Job completes or fails. */
  end(taskId: string, exitCode: number, reason = exitCode === 0 ? "Completed" : "Error"): void {
    const one = this.byTask(taskId);
    const at = new Date(this.clock).toISOString();
    one.pod = { ...one.pod!, status: { phase: exitCode === 0 ? "Succeeded" : "Failed", containerStatuses: [{ name: "worker", state: { terminated: { exitCode, reason, finishedAt: at } } }] } };
    one.job = {
      ...one.job,
      status: exitCode === 0 ? { succeeded: 1, completionTime: at, conditions: [{ type: "Complete", status: "True", lastTransitionTime: at }] } : { failed: 1, conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", lastTransitionTime: at }] },
    };
  }

  /** The worker's pod went with its node: the Job failed, and there is no pod to read. */
  lose(taskId: string): void {
    const one = this.byTask(taskId);
    const at = new Date(this.clock).toISOString();
    one.pod = null;
    one.job = { ...one.job, status: { failed: 1, conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", message: "Job has reached the specified backoff limit", lastTransitionTime: at }] } };
  }

  wait(taskId: string, reason: string, message = ""): void {
    const one = this.byTask(taskId);
    one.pod = { ...one.pod!, status: { phase: "Pending", containerStatuses: [{ name: "worker", state: { waiting: { reason, message } } }] } };
  }

  /** A stopped worker's pod, at the end of its grace. */
  gone(taskId: string): void {
    this.byTask(taskId).pod = null;
  }
}

describe("the runner on Kubernetes", () => {
  let kube: StandInKube;
  let runner: KubernetesRunner;
  const workerEnv = { CLAUDE_CODE_OAUTH_TOKEN: "sample-token" };

  const make = (more: Partial<ConstructorParameters<typeof KubernetesRunner>[0]> = {}) =>
    new KubernetesRunner({
      api: kube,
      namespace: NS,
      image: "example/worker:0.1.0",
      pullPolicy: "IfNotPresent",
      install: "autopilot",
      savesClaim: "autopilot-saves",
      resources: { requests: { cpu: "1", memory: "4Gi" }, limits: { memory: "8Gi" } },
      pod: { nodeSelector: { "kubernetes.io/arch": "amd64" }, imagePullSecrets: [{ name: "registry" }] },
      ttlSeconds: 3600,
      recordsDir: path.join(dir, "workers"),
      workerEnvironment: async () => workerEnv,
      controlAddress: { public: "http://localhost:8080", service: "http://autopilot-api:8080" },
      now: () => kube.clock,
      watch: false,
      ...more,
    });

  beforeEach(() => {
    kube = new StandInKube();
    runner = make();
  });

  const start = (runId: string, extra: Record<string, string> = {}, on = runner) =>
    on.launch({
      issueKey: "ENG-42",
      clientToken: `run-${runId}`,
      environment: { AUTOPILOT_RUN_ID: runId, AUTOPILOT_CONTROL_URL: "http://localhost:8080", ...extra },
    });
  const idOf = (arn: string) => arn.split("/").pop()!;

  it("starts a worker as ECS starts a task: one Job, the same environment, the saves, no time limit, no token", async () => {
    const arn = await start("aaaaaaaaaaaa");
    const taskId = idOf(arn);
    expect(arn).toBe(`kubernetes:task/${taskId}`);
    expect(taskId).toMatch(/^[0-9a-f]{32}$/);
    const { job } = kube.byTask(taskId);
    const spec = job.spec as { backoffLimit: number; ttlSecondsAfterFinished: number; template: { metadata: { labels: Record<string, string> }; spec: Record<string, unknown> & { containers: { env: { name: string; value: string }[] }[] } } };
    expect(spec.backoffLimit).toBe(0);
    expect(spec.ttlSecondsAfterFinished).toBe(3600);
    expect(spec).not.toHaveProperty("activeDeadlineSeconds");
    expect(spec.template.spec).not.toHaveProperty("activeDeadlineSeconds");
    expect(spec.template.spec).toMatchObject({
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      nodeSelector: { "kubernetes.io/arch": "amd64" },
      imagePullSecrets: [{ name: "registry" }],
      volumes: [{ name: "saves", persistentVolumeClaim: { claimName: "autopilot-saves" } }],
      containers: [
        {
          name: "worker",
          image: "example/worker:0.1.0",
          imagePullPolicy: "IfNotPresent",
          resources: { requests: { cpu: "1", memory: "4Gi" }, limits: { memory: "8Gi" } },
          volumeMounts: [{ name: "saves", mountPath: "/mnt/autopilot" }],
        },
      ],
    });
    // What the worker starts with: the Job names its keys, the container gets their values.
    const env = kube.byTask(taskId).env!;
    expect(JSON.stringify(job)).not.toContain("sample-token");
    expect(env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "sample-token",
      AUTOPILOT_RUN_ID: "aaaaaaaaaaaa",
      // The API's Service, not the address people open.
      AUTOPILOT_CONTROL_URL: "http://autopilot-api:8080",
      AUTOPILOT_RUNTIME: "kubernetes",
      AUTOPILOT_SHARED_DIR: "/mnt/autopilot",
    });
    expect(job.metadata?.labels).toEqual({ [KUBE_LABELS.install]: "autopilot", [KUBE_LABELS.taskId]: taskId });
    expect(spec.template.metadata.labels).toEqual(job.metadata?.labels);
    expect(job.metadata?.annotations).toMatchObject({ [KUBE_NOTES.startedBy]: "autopilot/eng-42", [KUBE_NOTES.runId]: "aaaaaaaaaaaa", [KUBE_NOTES.controlUrl]: "http://localhost:8080" });
    expect(await runner.countRunning()).toBe(1);
    expect(await runner.findForIssue("ENG-42")).toEqual([arn]);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "RUNNING", runId: "aaaaaaaaaaaa", controlUrl: "http://localhost:8080" });
    expect((await runner.recentTasks()).map((task) => [task.taskId, task.startedBy, task.lastStatus])).toEqual([[taskId, "autopilot/eng-42", "RUNNING"]]);
  });

  it("mounts no saves without a claim, and says a pod not yet placed is pending", async () => {
    runner = make({ savesClaim: undefined, resources: undefined, pod: undefined });
    const taskId = idOf(await start("a1a1a1a1a1a1"));
    const spec = kube.byTask(taskId).job.spec as { template: { spec: Record<string, unknown> & { containers: Record<string, unknown>[] } } };
    expect(spec.template.spec).not.toHaveProperty("volumes");
    expect(spec.template.spec).not.toHaveProperty("nodeSelector");
    expect(spec.template.spec.containers[0]).not.toHaveProperty("volumeMounts");
    expect(spec.template.spec.containers[0]!.env).not.toContainEqual(expect.objectContaining({ name: "AUTOPILOT_SHARED_DIR" }));
    kube.wait(taskId, "ContainerCreating");
    expect(await runner.describe(`kubernetes:task/${taskId}`)).toMatchObject({ lastStatus: "PENDING" });
    // Its log is not there yet: nothing to read, not a failure.
    expect(await runner.read(taskId)).toBeNull();
  });

  it("starts one Job for one client token, and refuses the token for another request", async () => {
    const arn = await start("bbbbbbbbbbbb");
    const before = kube.calls.length;
    expect(await start("bbbbbbbbbbbb")).toBe(arn);
    // Started already: nothing is handed over again.
    expect(kube.calls.slice(before).filter((call) => call.startsWith("PATCH") || call.includes("/secrets"))).toEqual([]);
    await expect(start("bbbbbbbbbbbb", { AUTOPILOT_TASK_KIND: "draft" })).rejects.toMatchObject({ name: "LaunchConflict" });
    expect(kube.made.size).toBe(1);
    expect(kube.secrets.size).toBe(1);
  });

  it("writes no key into the Job: they are in a Secret of the worker's own, owned by its Job, and named by reference", async () => {
    const keys = { CLAUDE_CODE_OAUTH_TOKEN: "sample-token", CODEX_API_KEY: "sample-codex-key", AUTOPILOT_MCP_TOKENS: '{"figma":"sample-figma-token"}' };
    runner = make({ workerEnvironment: async () => keys });
    const arn = await start("b1b1b1b1b1b1", { AUTOPILOT_RUN_TOKEN: "sample-run-token", AUTOPILOT_CLAUDE_PLAN: "shared" });
    const taskId = idOf(arn);
    const name = `autopilot-worker-${taskId}`;
    const { job, env } = kube.byTask(taskId);
    // Made held, its keys handed over, then let go: the worker never starts without them.
    expect(kube.calls.filter((call) => !call.startsWith("GET"))).toEqual([`POST ${JOBS}`, `POST ${SECRETS}`, `PATCH ${JOBS}/${name}`]);
    expect((job.spec as JobSpec).suspend).toBe(false);

    // Nothing anyone who may read Jobs or pods could take: every value but four plain ones is named, not written.
    const written = JSON.stringify([job, kube.byTask(taskId).pod]);
    for (const value of ["sample-token", "sample-codex-key", "sample-figma-token", "sample-run-token"]) expect(written).not.toContain(value);
    const variables = (job.spec as JobSpec).template.spec.containers[0]!.env;
    const plain = variables.filter((one) => one.value !== undefined).map((one) => one.name).sort();
    expect(plain).toEqual(["AUTOPILOT_CONTROL_URL", "AUTOPILOT_RUNTIME", "AUTOPILOT_RUN_ID", "AUTOPILOT_SHARED_DIR"]);
    for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "AUTOPILOT_MCP_TOKENS", "AUTOPILOT_RUN_TOKEN", "AUTOPILOT_CLAUDE_PLAN"]) {
      expect(variables).toContainEqual({ name: key, valueFrom: { secretKeyRef: { name, key } } });
    }

    // The Secret: this worker's alone, labelled as its Job is, owned by it, never changed.
    const secret = kube.secrets.get(name)!;
    expect(secret.metadata).toEqual({ name, labels: job.metadata!.labels, ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name, uid: job.metadata!.uid }] });
    expect(secret).toMatchObject({ type: "Opaque", immutable: true });
    expect(Object.keys(secret.data).sort()).toEqual(["AUTOPILOT_CLAUDE_PLAN", "AUTOPILOT_MCP_TOKENS", "AUTOPILOT_RUN_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"]);
    // The worker has exactly the environment it had before.
    expect(env).toEqual({
      ...keys,
      AUTOPILOT_RUN_ID: "b1b1b1b1b1b1",
      AUTOPILOT_CONTROL_URL: "http://autopilot-api:8080",
      AUTOPILOT_RUN_TOKEN: "sample-run-token",
      AUTOPILOT_CLAUDE_PLAN: "shared",
      AUTOPILOT_RUNTIME: "kubernetes",
      AUTOPILOT_SHARED_DIR: "/mnt/autopilot",
    });
    // The runner never reads a Secret: its Role does not let it.
    expect(kube.calls.filter((call) => call.includes("/secrets") && !call.startsWith("POST"))).toEqual([]);

    // Gone with its Job: when the API tidies an ended worker away, and when Kubernetes' time-to-live does.
    kube.end(taskId, 0);
    await runner.sweep();
    expect(kube.secrets.has(name)).toBe(false);
    const other = idOf(await start("b2b2b2b2b2b2"));
    expect(kube.secrets.has(`autopilot-worker-${other}`)).toBe(true);
    kube.end(other, 0);
    kube.expire(other);
    expect(kube.secrets.size).toBe(0);
  });

  it("goes with its Job when a run is stopped", async () => {
    const taskId = idOf(await start("b3b3b3b3b3b3"));
    expect(kube.secrets.size).toBe(1);
    await runner.stopRun(taskId, "b3b3b3b3b3b3", "");
    expect(kube.secrets.size).toBe(0);
  });

  it("never starts a worker without its keys, and leaves nothing behind when a launch stops half way", async () => {
    // The Secret refused (or the API stopped before it): the Job stays held, and no pod is made.
    kube.fail = { method: "POST", path: SECRETS, status: 500, message: "etcdserver: request timed out" };
    await expect(start("c3c3c3c3c3c3")).rejects.toThrow("Kubernetes answered 500");
    const held = [...kube.made.keys()][0]!.replace("autopilot-worker-", "");
    expect(kube.byTask(held).pod).toBeNull();
    expect(await runner.describe(`kubernetes:task/${held}`)).toMatchObject({ lastStatus: "PROVISIONING" });
    // Not yet: a launch takes a few calls.
    await runner.sweep();
    expect(kube.byTask(held).job.metadata?.name).toBeDefined();
    // Never finished: it failed to start, as ECS says, and its Job is removed.
    kube.clock += LAUNCH_GRACE_MS + 1;
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    expect(await runner.describe(`kubernetes:task/${held}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: "TaskFailedToStart", stoppedReason: expect.stringContaining("did not finish") });
    expect(kube.byTask(held).job.metadata?.name).toBeUndefined();
    expect(kube.byTask(held).env).toBeNull();
    expect(kube.secrets.size).toBe(0);

    // Let go refused: the Secret is there, owned; the same launch again finishes it.
    kube.fail = { method: "PATCH", path: JOBS, status: 500, message: "try again" };
    await expect(start("c4c4c4c4c4c4")).rejects.toThrow("Kubernetes answered 500");
    expect(kube.secrets.size).toBe(1);
    const again = idOf(await start("c4c4c4c4c4c4"));
    expect(kube.byTask(again).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sample-token", AUTOPILOT_RUN_ID: "c4c4c4c4c4c4" });
    expect(kube.secrets.size).toBe(1);

    // Let go refused, and never asked again: the Job is removed, and its Secret with it.
    kube.fail = { method: "PATCH", path: JOBS, status: 500, message: "try again" };
    const late = await start("c5c5c5c5c5c5").catch(() => null);
    expect(late).toBeNull();
    expect(kube.secrets.size).toBe(2);
    kube.clock += LAUNCH_GRACE_MS + 1;
    await runner.sweep();
    expect(kube.secrets.size).toBe(1);
    expect([...kube.secrets.keys()]).toEqual([`autopilot-worker-${again}`]);
  });

  it("leaves a Job the published 0.1.0 made with its keys in it to run, and tidies it as before", async () => {
    const taskId = "0123456789abcdef0123456789abcdef";
    kube.makeOld(taskId, { [KUBE_NOTES.startedBy]: "autopilot/eng-42", [KUBE_NOTES.runId]: "d4d4d4d4d4d4" }, { CLAUDE_CODE_OAUTH_TOKEN: "sample-token", AUTOPILOT_RUN_ID: "d4d4d4d4d4d4" });
    expect(await runner.countRunning()).toBe(1);
    expect(await runner.describe(`kubernetes:task/${taskId}`)).toMatchObject({ lastStatus: "RUNNING", runId: "d4d4d4d4d4d4" });
    kube.end(taskId, 0);
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    expect(kube.byTask(taskId).job.metadata?.name).toBeUndefined();
    expect(kube.calls.filter((call) => call.startsWith("PATCH") || call.includes("/secrets"))).toEqual([]);
  });

  it("keeps an ended worker's log and record, deletes its Job, and remembers it as ECS does", async () => {
    const arn = await start("dddddddddddd");
    const taskId = idOf(arn);
    kube.say(taskId, '{"runId":"dddddddddddd","kind":"end","seq":3}');
    kube.end(taskId, 0);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 0 });
    expect(await runner.countRunning()).toBe(0);
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    expect(kube.calls).toContain(`DELETE ${JOBS}/autopilot-worker-${taskId}?propagationPolicy=Background`);
    kube.gone(taskId);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 0, runId: "dddddddddddd" });
    const page = await runner.read(taskId);
    expect(page?.lines.map((line) => line.message)).toEqual(["worker started", '{"runId":"dddddddddddd","kind":"end","seq":3}']);
    // Read on from where the page stopped: nothing new.
    expect((await runner.read(taskId, page!.next))?.lines).toEqual([]);
    expect(await runner.findTask("dddddddddddd", 0)).toBe(taskId);
    const found = await runner.search({ pattern: '{ $.kind = "end" }', since: 0 } as never);
    expect(found.lines).toEqual([expect.objectContaining({ stream: `run/worker/${taskId}`, message: '{"runId":"dddddddddddd","kind":"end","seq":3}' })]);
    expect((await runner.recentTasks()).map((task) => [task.taskId, task.lastStatus])).toEqual([[taskId, "STOPPED"]]);
    // The same token after it ended is the same task, as ECS answers within the hour.
    const posts = kube.calls.filter((call) => call === `POST ${JOBS}`).length;
    expect(await start("dddddddddddd")).toBe(arn);
    expect(kube.calls.filter((call) => call === `POST ${JOBS}`).length).toBe(posts);
    // An hour on, it is forgotten, as ECS forgets.
    kube.clock += 61 * 60_000;
    expect(await runner.describe(arn)).toBeNull();
  });

  it("reads a live worker's log from where the page stopped, to the nanosecond", async () => {
    const taskId = idOf(await start("c1c1c1c1c1c1"));
    kube.say(taskId, "one", kube.clock + 400);
    const first = await runner.read(taskId);
    expect(first?.lines.map((line) => line.message)).toEqual(["worker started", "one"]);
    kube.say(taskId, "two", kube.clock + 700);
    const next = await runner.read(taskId, first!.next);
    expect(next?.lines.map((line) => line.message)).toEqual(["two"]);
    expect(next?.lines[0]?.at).toBe(kube.clock + 700);
  });

  it("says a worker that ran out of memory, or lost its pod, stopped with why", async () => {
    const oom = await start("e1e1e1e1e1e1");
    kube.end(idOf(oom), 137, "OOMKilled");
    expect(await runner.describe(oom)).toMatchObject({ lastStatus: "STOPPED", exitCode: 137, containerReason: "OutOfMemoryError: Container killed due to memory usage" });
    const lost = await start("e2e2e2e2e2e2");
    kube.lose(idOf(lost));
    expect(await runner.describe(lost)).toMatchObject({ lastStatus: "STOPPED", containerReason: expect.stringContaining("The worker's pod was lost") });
    await runner.sweep();
    expect(await runner.describe(lost)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", containerReason: expect.stringContaining("was lost") });
  });

  it("stops a run when asked: its Job deleted, its pod read until it is gone, then stopped by user", async () => {
    const arn = await start("eeeeeeeeeeee");
    const taskId = idOf(arn);
    expect(await runner.stopRun(taskId, "ffffffffffff", "")).toMatchObject({ kind: "refused", why: "other_run" });
    expect(await runner.stopRun(taskId, "eeeeeeeeeeee", "Stopped from Autopilot")).toMatchObject({ kind: "stopped" });
    expect(kube.calls).toContain(`DELETE ${JOBS}/autopilot-worker-${taskId}?propagationPolicy=Background`);
    // In its grace: going, no longer counted, and asked again it is already stopping.
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "DEACTIVATING", runId: "eeeeeeeeeeee" });
    expect(await runner.countRunning()).toBe(0);
    expect(await runner.workerTask(taskId)).toMatchObject({ desiredStatus: "STOPPED", runId: "eeeeeeeeeeee" });
    expect(await runner.stopRun(taskId, "eeeeeeeeeeee", "")).toMatchObject({ kind: "stopping" });
    kube.say(taskId, "saved, and stopping");
    await runner.sweep();
    kube.gone(taskId);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", runId: "eeeeeeeeeeee" });
    expect(await runner.stopRun(taskId, "eeeeeeeeeeee", "")).toMatchObject({ kind: "over" });
    expect((await runner.read(taskId))?.lines.map((line) => line.message)).toEqual(["worker started", "saved, and stopping"]);
  });

  it("follows a stopped worker's log by itself until its pod is gone", async () => {
    runner = make({ watch: true, stopPollMs: 5 });
    const arn = await start("f1f1f1f1f1f1");
    const taskId = idOf(arn);
    await runner.stopRun(taskId, "f1f1f1f1f1f1", "");
    kube.say(taskId, "last words");
    await new Promise((resolve) => setTimeout(resolve, 40));
    kube.gone(taskId);
    for (let i = 0; i < 50; i++) {
      if ((await readFile(path.join(dir, "workers", `${taskId}.json`), "utf8").catch(() => null)) !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const record = JSON.parse(await readFile(path.join(dir, "workers", `${taskId}.json`), "utf8")) as { stopCode: string; runId: string };
    expect(record).toMatchObject({ stopCode: "UserInitiated", runId: "f1f1f1f1f1f1" });
    expect(await readFile(path.join(dir, "workers", `${taskId}.log`), "utf8")).toContain("last words");
  });

  it("says a worker whose image cannot be had failed to start, as ECS does: at once, or after a while for a pull", async () => {
    const never = await start("abababababab");
    kube.wait(idOf(never), "ErrImageNeverPull", 'Container image "example/worker:0.1.0" is not present with pull policy of Never');
    const pulling = await start("acacacacacac");
    kube.wait(idOf(pulling), "ImagePullBackOff", "Back-off pulling image");
    await runner.sweep();
    expect(await runner.describe(never)).toMatchObject({ lastStatus: "STOPPED", stopCode: "TaskFailedToStart", stoppedReason: expect.stringContaining("ErrImageNeverPull") });
    // A registry may answer again: not yet.
    expect(await runner.describe(pulling)).toMatchObject({ lastStatus: "PENDING" });
    kube.clock += PULL_GRACE_MS + 1;
    await runner.sweep();
    expect(await runner.describe(pulling)).toMatchObject({ lastStatus: "STOPPED", stopCode: "TaskFailedToStart" });
  });

  it("lists, reads and stops only its own install's Jobs", async () => {
    const other = make({ install: "another" });
    const theirs = idOf(await start("adadadadadad", {}, other));
    expect(await runner.countRunning()).toBe(0);
    expect(await runner.recentTasks()).toEqual([]);
    expect(await runner.describe(`kubernetes:task/${theirs}`)).toBeNull();
    expect(await runner.workerTask(theirs)).toBeNull();
    expect(await runner.stopRun(theirs, "adadadadadad", "")).toMatchObject({ kind: "over", task: null });
    expect(await runner.describe("kubernetes:task/not-a-task")).toBeNull();
    expect(await other.countRunning()).toBe(1);
  });

  it("keeps a person's Stop theirs when the worker ends as it is asked and its Job is not deleted at first", async () => {
    const arn = await start("cbcbcbcbcbcb");
    const taskId = idOf(arn);
    // The Stop's own delete is refused: its mark stays, and the worker ends meanwhile.
    kube.fail = { method: "DELETE", path: JOBS, status: 500, message: "try again" };
    await expect(runner.stopRun(taskId, "cbcbcbcbcbcb", "Stopped from Autopilot")).rejects.toThrow("Kubernetes answered 500");
    kube.end(taskId, 143);
    // The sweep keeps its record and takes the mark, and then its delete is refused too.
    kube.fail = { method: "DELETE", path: JOBS, status: 500, message: "try again" };
    expect(await runner.sweep()).toBe("");
    // Ended, its Job still there, no mark: what was kept of this very Job says who stopped it.
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "Task stopped by user", exitCode: 143 });
    // And the next sweep keeps the same again, not a worker that ended by itself.
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "Task stopped by user", exitCode: 143 });
    expect((await runner.recentTasks()).find((one) => one.taskId === taskId)).toMatchObject({ stopCode: "UserInitiated" });
  });

  it("goes by the Job itself when the record kept under its name is of an earlier worker", async () => {
    const arn = await start("cdcdcdcdcdcd");
    const taskId = idOf(arn);
    kube.end(taskId, 1);
    // A record of another Job of the same name, made at another time: not this one's last word.
    await mkdir(path.join(dir, "workers"), { recursive: true });
    const earlier = {
      taskId,
      createdAt: new Date(kube.clock - 3 * 3_600_000).toISOString(),
      stoppedAt: new Date(kube.clock - 2 * 3_600_000).toISOString(),
      stopCode: "UserInitiated",
      stoppedReason: "Task stopped by user",
      containerReason: "OutOfMemoryError: Container killed due to memory usage",
      exitCode: 124,
    };
    await writeFile(path.join(dir, "workers", `${taskId}.json`), JSON.stringify(earlier));
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1 });
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    const now = await runner.describe(arn);
    expect(now).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1 });
    expect(now).not.toHaveProperty("containerReason");
    expect(JSON.parse(await readFile(path.join(dir, "workers", `${taskId}.json`), "utf8"))).toMatchObject({ createdAt: kube.byTask(taskId).job.metadata?.creationTimestamp, stoppedAt: new Date(kube.clock).toISOString() });
  });

  it("keeps how a worker ended when its Job's delete is refused and its pod is gone by the next tidy", async () => {
    const arn = await start("c6c6c6c6c6c6");
    const taskId = idOf(arn);
    kube.say(taskId, "out of time");
    // The container's own time limit: exit 124, which is not a worker that died. Its Job is marked
    // failed a moment after its pod ended.
    const endedAt = kube.clock;
    kube.end(taskId, 124);
    kube.byTask(taskId).job.status!.conditions![0]!.lastTransitionTime = new Date(endedAt + 3_000).toISOString();
    kube.clock += 10_000;
    // The first tidy keeps the record and the log, and its delete is refused.
    kube.fail = { method: "DELETE", path: JOBS, status: 500, message: "try again" };
    expect(await runner.sweep()).toBe("");
    // Kubernetes removes the ended pod; the Job stays, and alone would say the pod was lost.
    kube.gone(taskId);
    const ended = { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", stoppedReason: "Essential container in task exited", exitCode: 124, runId: "c6c6c6c6c6c6" };
    const described = await runner.describe(arn);
    expect(described).toMatchObject(ended);
    expect(described).not.toHaveProperty("containerReason");
    const listed = (await runner.recentTasks()).find((one) => one.taskId === taskId);
    expect(listed).toMatchObject({ ...ended, stoppedAt: new Date(endedAt).toISOString() });
    // The next tidy keeps the same, and its delete goes through.
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    expect(kube.byTask(taskId).job.metadata?.name).toBeUndefined();
    expect(await runner.describe(arn)).toEqual(described);
    expect((await runner.recentTasks()).find((one) => one.taskId === taskId)).toEqual(listed);
    // The log the first tidy kept is still whole: the second found no pod to read.
    expect((await runner.read(taskId))?.lines.map((line) => line.message)).toEqual(["worker started", "out of time"]);
  });

  it("takes how a worker ended from a later sight when the first tidy came before its pod said", async () => {
    const arn = await start("c8c8c8c8c8c8");
    const taskId = idOf(arn);
    kube.end(taskId, 124);
    // The Job says it failed; its pod has not yet said how its container ended.
    const one = kube.byTask(taskId);
    one.pod = { ...one.pod!, status: { phase: "Running", containerStatuses: [{ name: "worker", state: { running: { startedAt: new Date(kube.clock).toISOString() } } }] } };
    kube.fail = { method: "DELETE", path: JOBS, status: 500, message: "try again" };
    expect(await runner.sweep()).toBe("");
    expect(await runner.describe(arn)).not.toHaveProperty("exitCode");
    // Now it has: the next tidy takes what the first did not see.
    kube.end(taskId, 124);
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
    const described = await runner.describe(arn);
    expect(described).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 124 });
    expect(described).not.toHaveProperty("containerReason");
  });

  it("says what Kubernetes refused, and never hides a failed read", async () => {
    kube.fail = { method: "POST", path: JOBS, status: 403, message: 'jobs.batch is forbidden: User "system:serviceaccount:autopilot:autopilot" cannot create resource "jobs"' };
    const refused = await start("aeaeaeaeaeae").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(KubeError);
    expect((refused as KubeError).message).toMatch(/^Kubernetes answered 403: jobs\.batch is forbidden/);
    kube.fail = { method: "GET", path: JOBS, status: 500, message: "etcdserver: request timed out" };
    await expect(runner.countRunning()).rejects.toThrow("Kubernetes answered 500");
    // The tick's tidying goes on past one worker it cannot tidy, and says so.
    const said: string[] = [];
    runner = make({ say: (line) => said.push(line) });
    const ended = await start("afafafafafaf");
    kube.end(idOf(ended), 1);
    kube.fail = { method: "DELETE", path: JOBS, status: 500, message: "try again" };
    expect(await runner.sweep()).toBe("");
    expect(said.join("\n")).toContain("could not be tidied away");
    expect(await runner.sweep()).toBe("1 ended worker(s) removed");
  });

  it("knows an ended Job by its conditions or its pod's count", () => {
    expect(jobEnded({ status: { active: 1 } })).toBe(false);
    expect(jobEnded({ status: { conditions: [{ type: "Complete", status: "True" }] } })).toBe(true);
    expect(jobEnded({ status: { conditions: [{ type: "FailureTarget", status: "True" }] } })).toBe(true);
    expect(jobEnded({ status: { conditions: [{ type: "Failed", status: "False" }] } })).toBe(false);
    expect(jobEnded({ status: { failed: 1 } })).toBe(true);
  });
});

describe("the Kubernetes API from inside a pod", () => {
  it("is refused plainly outside a cluster, and reads its namespace from its service account", async () => {
    expect(() => InClusterKube.fromEnv({}, dir)).toThrow("inside a Kubernetes cluster");
    expect(podNamespace(dir)).toBeNull();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(dir, "namespace"), "autopilot\n");
    expect(podNamespace(dir)).toBe("autopilot");
    await writeFile(path.join(dir, "ca.crt"), "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n");
    expect(() => InClusterKube.fromEnv({ KUBERNETES_SERVICE_HOST: "10.96.0.1", KUBERNETES_SERVICE_PORT: "x" }, dir)).toThrow("KUBERNETES_SERVICE_PORT");
    expect(InClusterKube.fromEnv({ KUBERNETES_SERVICE_HOST: "10.96.0.1", KUBERNETES_SERVICE_PORT: "443" }, dir)).toBeInstanceOf(InClusterKube);
  });

  it("sends a change to a Job as a merge patch, and everything else as JSON", () => {
    expect(contentTypeOf("PATCH")).toBe("application/merge-patch+json");
    expect(contentTypeOf("POST")).toBe("application/json");
  });
});
