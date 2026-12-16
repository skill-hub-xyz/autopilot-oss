import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InClusterKube, KUBE_LABELS, KUBE_NOTES, KubeError, KubernetesRunner, PULL_GRACE_MS, jobEnded, podNamespace, type Job, type KubeAnswer, type KubeLike, type Pod } from "../src/kubernetes";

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

interface Made {
  job: Job & { spec?: Record<string, unknown> };
  pod: Pod | null;
  logs: string[];
}

const answer = (status: number, body: unknown = {}): KubeAnswer => ({ status, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) });

/** The Kubernetes API, as far as the runner uses it: Jobs, their pods, and the pods' logs. */
class StandInKube implements KubeLike {
  readonly made = new Map<string, Made>();
  readonly calls: string[] = [];
  /** The next call of this method and path start answers with this, once. */
  fail: { method: string; path: string; status: number; message: string } | null = null;
  clock = Date.parse("2026-12-14T10:00:00Z");

  private matches(labels: Record<string, string> | undefined, selector: string | null): boolean {
    if (!selector) return true;
    return selector.split(",").every((one) => {
      const [key, value] = one.split("=");
      return labels?.[key!] === value;
    });
  }

  async call(method: string, apiPath: string, body?: unknown): Promise<KubeAnswer> {
    const url = new URL(apiPath, "http://kube");
    this.calls.push(`${method} ${url.pathname}${url.searchParams.get("propagationPolicy") ? `?propagationPolicy=${url.searchParams.get("propagationPolicy")}` : ""}`);
    if (this.fail && this.fail.method === method && url.pathname.startsWith(this.fail.path)) {
      const failed = this.fail;
      this.fail = null;
      return answer(failed.status, { kind: "Status", message: failed.message });
    }
    const selector = url.searchParams.get("labelSelector");
    if (url.pathname === JOBS && method === "POST") {
      const job = body as Made["job"] & { spec: { template: { metadata: { labels: Record<string, string>; annotations: Record<string, string> } } } };
      const name = job.metadata!.name!;
      if (this.made.has(name)) return answer(409, { kind: "Status", message: `jobs.batch "${name}" already exists` });
      const created = new Date(this.clock).toISOString();
      const pod: Pod = {
        metadata: { name: `${name}-x7k2p`, labels: job.spec.template.metadata.labels, annotations: job.spec.template.metadata.annotations, creationTimestamp: created },
        status: { phase: "Running", containerStatuses: [{ name: "worker", state: { running: { startedAt: created } } }] },
      };
      this.made.set(name, { job: { ...job, metadata: { ...job.metadata, creationTimestamp: created }, status: { active: 1 } }, pod, logs: [`${new Date(this.clock).toISOString()} worker started`] });
      return answer(201, job);
    }
    if (url.pathname === JOBS && method === "GET") {
      return answer(200, { items: [...this.made.values()].filter((one) => one.job.metadata?.name && this.jobThere(one) && this.matches(one.job.metadata.labels, selector)).map((one) => one.job) });
    }
    if (url.pathname.startsWith(`${JOBS}/`)) {
      const one = this.made.get(url.pathname.slice(JOBS.length + 1));
      if (!one || !this.jobThere(one)) return answer(404, { kind: "Status", message: "not found" });
      if (method === "GET") return answer(200, one.job);
      if (method === "DELETE") {
        one.job = { ...one.job, metadata: { ...one.job.metadata, name: undefined } };
        // Background: the Job is gone at once, its pod ends in its grace.
        if (one.pod) one.pod = { ...one.pod, metadata: { ...one.pod.metadata, deletionTimestamp: new Date(this.clock).toISOString() } };
        return answer(200, { kind: "Status", status: "Success" });
      }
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
    const env = Object.fromEntries(spec.template.spec.containers[0]!.env.map((one) => [one.name, one.value]));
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
    expect(await start("bbbbbbbbbbbb")).toBe(arn);
    await expect(start("bbbbbbbbbbbb", { AUTOPILOT_TASK_KIND: "draft" })).rejects.toMatchObject({ name: "LaunchConflict" });
    expect(kube.made.size).toBe(1);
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
});
