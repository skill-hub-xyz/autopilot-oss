import { createHash } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { verifyTaskToken, type RunnerCheckClaims } from "@autopilot/core";
import { INSTALL_STOP_CODE, type EngineLike } from "@autopilot/connectors/docker";
import { FileStore } from "@autopilot/connectors/file-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announceSetup, SETUP_KEY } from "../src/first-run";
import { buildDeps } from "../src/index";
import { POLL_KEY, POLL_TICKETS, pollLinear } from "../src/linear-poll";
import type { Deps } from "../src/ports";
import type { OpsPort } from "../src/web/ops/port";
import { awsCredentialsPresent, dockerEnvConfig, dockerParts, dockerSettings, kubernetesSettings, runtimeOf, selfHostParts, stopDockerWorkers } from "../src/runtime";
import { keptJobs, lambdaEvent, serveFile, writeAnswer } from "../src/server";
import { handleRunnerCheckTask } from "../src/tasks/runner-check";
import { CHECK_FILE_KEY, CHECK_KEY, CHECK_LOST_MS, checkView, startRunnerCheck, type RunnerCheckDoc } from "../src/web/ops/runner-check";
import type { WebCall } from "../src/web/route";
import { NOW, RUN_KEY, setup, taggedObjects } from "./world";

/** Autopilot without AWS: the runtime switch, the API as a server, Linear without a webhook, Test the runner. */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ap-api-selfhost-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the runtime switch", () => {
  it("is AWS when unset, as production's install has always run, and docker when asked", () => {
    expect(runtimeOf({})).toBe("aws");
    expect(runtimeOf({ AUTOPILOT_RUNTIME: "" })).toBe("aws");
    expect(runtimeOf({ AUTOPILOT_RUNTIME: "aws" })).toBe("aws");
    expect(runtimeOf({ AUTOPILOT_RUNTIME: " Docker " })).toBe("docker");
    expect(runtimeOf({ AUTOPILOT_RUNTIME: "kubernetes" })).toBe("kubernetes");
    expect(() => runtimeOf({ AUTOPILOT_RUNTIME: "nomad" })).toThrow("aws, docker or kubernetes");
  });

  it("reads the docker settings with their defaults, and refuses ones it cannot use", () => {
    const settings = dockerSettings({});
    expect(settings).toMatchObject({
      dataDir: "/data",
      publicUrl: "http://localhost:8080",
      controlUrl: "http://api:8080",
      port: 8080,
      socketPath: "/var/run/docker.sock",
      workerImage: "ghcr.io/skill-hub-xyz/autopilot-worker:latest",
      adminIds: [],
    });
    expect(dockerSettings({ AUTOPILOT_URL: "https://autopilot.example.com/", WEB_ADMIN_IDS: "12, 34" })).toMatchObject({
      publicUrl: "https://autopilot.example.com",
      adminIds: [12, 34],
    });
    expect(() => dockerSettings({ AUTOPILOT_URL: "localhost:8080" })).toThrow("AUTOPILOT_URL");
    expect(() => dockerSettings({ AUTOPILOT_URL: "http://example.com/path" })).toThrow("AUTOPILOT_URL");
    expect(() => dockerSettings({ WEB_ADMIN_IDS: "octo-cat" })).toThrow("WEB_ADMIN_IDS");
    expect(() => dockerSettings({ PORT: "0" })).toThrow("PORT");
  });

  it("gives the function settings with no ECS and the web app on, at the address people open", () => {
    const env = dockerEnvConfig({}, dockerSettings({ AUTOPILOT_URL: "http://localhost:8088", LINEAR_TEAM_KEY: "ENG" }), "abc");
    expect(env).toMatchObject({ runtime: "docker", clusterArn: "", teamKey: "ENG", build: "abc" });
    expect(env.web).toEqual({ state: "on", config: { origin: "http://localhost:8088", adminIds: [] } });
    expect(env.ui).toMatchObject({ bucket: "volume", workerSecretId: "autopilot/worker", mcpSecretId: "autopilot/mcp" });
  });

  it("knows whether AWS credentials are present without asking AWS", () => {
    const none = { AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "none") };
    expect(awsCredentialsPresent(none)).toBe(false);
    expect(awsCredentialsPresent({ ...none, AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "sample" })).toBe(true);
    expect(awsCredentialsPresent({ ...none, AWS_PROFILE: "readonly" })).toBe(true);
  });

  it("puts the docker install together: its key, the run token key, the files, the runner, the same handler", async () => {
    const said: string[] = [];
    const env = { AUTOPILOT_DATA_DIR: dir, AUTOPILOT_URL: "http://localhost:8088", DOCKER_SOCKET: path.join(dir, "none.sock"), AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "none") };
    const parts = await dockerParts(env, "test", (line) => said.push(line));
    expect(said).toHaveLength(2);
    expect(said.join(" ")).not.toMatch(/[A-Za-z0-9+/]{40,}/);
    expect((await stat(path.join(dir, ".secret-key"))).mode & 0o777).toBe(0o600);
    // A second start finds both, and says nothing.
    await dockerParts(env, "test", (line) => said.push(line));
    expect(said).toHaveLength(2);

    const deps = buildDeps({ docker: parts, enqueue: async () => undefined });
    expect(deps.env.runtime).toBe("docker");
    expect(deps.publicBaseUrl).toBe("http://localhost:8088");
    expect(deps.ui.objects).toBe(parts.objects);
    expect((deps.ui.connectors as { workerRequired?: string[] }).workerRequired).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(deps.ui.ops.awsCredentials).toBe(false);
    expect(deps.ui.ops.production).toBeNull();
    // The control secret has its run token key, and nothing else yet: the rest is set up in the web app.
    await expect(deps.secrets()).rejects.toThrow("The control secret lacks");
    const kept = await readFile(path.join(dir, "secrets", (await parts.secrets.names()).map((name) => Buffer.from(name).toString("base64url"))[0] + ".secret"), "utf8");
    expect(kept).not.toContain("RUN_TOKEN_KEY");
  });

  it("prints the setup code as it starts, keeps it on the data volume, and prints the same code after a restart", async () => {
    const env = { AUTOPILOT_DATA_DIR: dir, AUTOPILOT_URL: "http://localhost:8088", DOCKER_SOCKET: path.join(dir, "none.sock"), AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "none") };
    const start = async () => {
      const deps = buildDeps({ docker: await dockerParts(env, "test", () => undefined), enqueue: async () => undefined });
      expect(deps.ui.connectors.writes).toBe(deps.ui.objects);
      const said: string[] = [];
      await announceSetup(deps, (line) => said.push(line));
      return said;
    };
    const first = await start();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^Autopilot is not set up yet\. Open http:\/\/localhost:8088\/setup and enter [A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const kept = JSON.parse(await readFile(path.join(dir, "objects", `${SETUP_KEY}~`), "utf8")) as { code: string };
    expect(kept.code).toBeTruthy();
    expect(await start()).toEqual(first);
  });

  it("stops the install's own runs before docker compose stops the API, as the install's stop, reading no key", async () => {
    // What `server.js stop-workers` does in the API's container (docker-compose.yml, pre_stop).
    const calls: string[] = [];
    const ended = new Set<string>();
    const TASK = "a".repeat(32);
    const engine: EngineLike = {
      async call(method, apiPath) {
        calls.push(`${method} ${apiPath}`);
        const json = (value: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(value)) });
        if (apiPath.startsWith("/containers/json")) {
          return json([{ Id: "x", Labels: { "autopilot.install": "autopilot-test", "autopilot.task-id": TASK }, State: ended.has(TASK) ? "exited" : "running" }]);
        }
        if (apiPath.endsWith("/stop?t=30")) {
          ended.add(TASK);
          return { status: 204, body: Buffer.alloc(0) };
        }
        if (apiPath === `/containers/autopilot-worker-${TASK}/json`) {
          if (method === "DELETE") return { status: 404, body: Buffer.alloc(0) };
          return json({ Config: { Labels: { "autopilot.install": "autopilot-test", "autopilot.task-id": TASK } }, State: { Status: "exited", ExitCode: 143 } });
        }
        if (apiPath.includes("/logs")) return { status: 200, body: Buffer.alloc(0) };
        if (method === "DELETE") return { status: 204, body: Buffer.alloc(0) };
        return json({ message: "not here" }, 404);
      },
    };
    const env = { AUTOPILOT_RUNTIME: "docker", AUTOPILOT_DATA_DIR: dir, AUTOPILOT_DOCKER_NETWORK: "autopilot-test" };
    expect(await stopDockerWorkers(env, () => undefined, engine)).toBe(1);
    // Only this install's workers, by its network's name; stopped with Stop's grace, then removed.
    expect(decodeURIComponent(calls[0]!)).toContain('"label":["autopilot.install=autopilot-test"]');
    expect(calls).toContain(`POST /containers/autopilot-worker-${TASK}/stop?t=30`);
    expect(calls).toContain(`DELETE /containers/autopilot-worker-${TASK}?force=1`);
    // Kept as the install's stop, not a person's: its run goes on once the API is back. Nothing else was written.
    expect(JSON.parse(await readFile(path.join(dir, "workers", `${TASK}.json`), "utf8"))).toMatchObject({ stopCode: INSTALL_STOP_CODE, exitCode: 143 });
    expect(await readdir(dir)).toEqual(["workers"]);
  });
});

describe("the kubernetes runtime", () => {
  const own = () => "autopilot";

  it("reads the chart's settings with their defaults, in the pod's own namespace", () => {
    expect(kubernetesSettings({}, own)).toMatchObject({
      namespace: "autopilot",
      install: "autopilot",
      pullPolicy: "IfNotPresent",
      ttlSeconds: 3600,
      dataDir: "/data",
      publicUrl: "http://localhost:8080",
      controlUrl: "http://autopilot-api:8080",
    });
    expect(kubernetesSettings({}, own)).not.toHaveProperty("savesClaim");
    const set = kubernetesSettings(
      {
        AUTOPILOT_NAMESPACE: "team-tools",
        AUTOPILOT_INSTALL: "ap",
        AUTOPILOT_CONTROL_URL: "http://ap-autopilot-api:8080",
        AUTOPILOT_WORKER_PULL_POLICY: "Never",
        AUTOPILOT_SAVES_CLAIM: "ap-autopilot-saves",
        AUTOPILOT_JOB_TTL_SECONDS: "600",
        AUTOPILOT_WORKER_RESOURCES: '{"requests":{"cpu":1,"memory":"4Gi"},"limits":{"memory":"8Gi"}}',
        AUTOPILOT_WORKER_POD: '{"nodeSelector":{"kubernetes.io/arch":"amd64"},"imagePullSecrets":[{"name":"registry"}]}',
      },
      own,
    );
    expect(set).toMatchObject({
      namespace: "team-tools",
      install: "ap",
      controlUrl: "http://ap-autopilot-api:8080",
      pullPolicy: "Never",
      savesClaim: "ap-autopilot-saves",
      ttlSeconds: 600,
      resources: { requests: { cpu: "1", memory: "4Gi" }, limits: { memory: "8Gi" } },
      pod: { nodeSelector: { "kubernetes.io/arch": "amd64" }, imagePullSecrets: [{ name: "registry" }] },
    });
    // The chart passes {} when nothing is set: nothing.
    expect(kubernetesSettings({ AUTOPILOT_WORKER_POD: "{}", AUTOPILOT_WORKER_RESOURCES: "{}" }, own)).not.toHaveProperty("pod");
  });

  it("refuses settings it cannot use, naming them", () => {
    expect(() => kubernetesSettings({}, () => null)).toThrow("AUTOPILOT_NAMESPACE");
    expect(() => kubernetesSettings({ AUTOPILOT_INSTALL: "-bad-" }, own)).toThrow("AUTOPILOT_INSTALL");
    expect(() => kubernetesSettings({ AUTOPILOT_WORKER_PULL_POLICY: "Sometimes" }, own)).toThrow("AUTOPILOT_WORKER_PULL_POLICY");
    expect(() => kubernetesSettings({ AUTOPILOT_SAVES_CLAIM: "Not A Claim" }, own)).toThrow("AUTOPILOT_SAVES_CLAIM");
    expect(() => kubernetesSettings({ AUTOPILOT_JOB_TTL_SECONDS: "5" }, own)).toThrow("AUTOPILOT_JOB_TTL_SECONDS");
    expect(() => kubernetesSettings({ AUTOPILOT_WORKER_RESOURCES: "cpu=1" }, own)).toThrow("AUTOPILOT_WORKER_RESOURCES must be JSON");
    expect(() => kubernetesSettings({ AUTOPILOT_WORKER_RESOURCES: '{"cpu":"1"}' }, own)).toThrow("AUTOPILOT_WORKER_RESOURCES");
    // Only where a pod may run, and how: never its containers, volumes or account.
    expect(() => kubernetesSettings({ AUTOPILOT_WORKER_POD: '{"serviceAccountName":"admin"}' }, own)).toThrow("AUTOPILOT_WORKER_POD");
    expect(() => kubernetesSettings({ AUTOPILOT_WORKER_POD: '{"hostNetwork":true}' }, own)).toThrow("AUTOPILOT_WORKER_POD");
  });

  it("puts the kubernetes install together: the same files and secrets, its runner on the Kubernetes API", async () => {
    const said: string[] = [];
    const asked: string[] = [];
    const kube = {
      call: async (method: string, apiPath: string) => {
        asked.push(`${method} ${apiPath.split("?")[0]}`);
        return { status: 200, body: Buffer.from('{"items":[]}') };
      },
    };
    const env = { AUTOPILOT_RUNTIME: "kubernetes", AUTOPILOT_DATA_DIR: dir, AUTOPILOT_URL: "http://localhost:8080", AWS_SHARED_CREDENTIALS_FILE: path.join(dir, "none") };
    const parts = await selfHostParts("kubernetes", env, "test", (line) => said.push(line), { kube, ownNamespace: () => "autopilot" });
    expect(parts.runtime).toBe("kubernetes");
    const deps = buildDeps({ docker: parts, enqueue: async () => undefined });
    expect(deps.env.runtime).toBe("kubernetes");
    // No saves claim was named: Test the runner says so as a note.
    expect(deps.env.noSaves).toBe(true);
    expect(deps.publicBaseUrl).toBe("http://localhost:8080");
    expect(await deps.launcher.countRunning()).toBe(0);
    expect(asked).toEqual(["GET /apis/batch/v1/namespaces/autopilot/jobs"]);
    // Outside a cluster, with no stand-in, it says so plainly.
    await expect(selfHostParts("kubernetes", env, "test", () => undefined, { ownNamespace: () => "autopilot" })).rejects.toThrow("inside a Kubernetes cluster");
  });
});

describe("the API as a server", () => {
  it("hands a request over as Lambda's function URL does, and writes the answer back", async () => {
    const seen: Record<string, unknown>[] = [];
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push(lambdaEvent(request, Buffer.concat(chunks)));
        writeAnswer(response, { statusCode: 201, headers: { "content-type": "application/json" }, cookies: ["a=1", "b=2"], body: "{}" });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const answer = await new Promise<{ status: number; cookies: string[] }>((resolve, reject) => {
      const sent = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/api/x?y=1", headers: { "content-type": "application/json", Authorization: "Bearer t" } }, (got) => {
        got.resume();
        got.on("end", () => resolve({ status: got.statusCode ?? 0, cookies: got.headers["set-cookie"] ?? [] }));
      });
      sent.on("error", reject);
      sent.end('{"a":1}');
    });
    server.close();
    expect(answer).toEqual({ status: 201, cookies: ["a=1", "b=2"] });
    expect(seen[0]).toMatchObject({
      version: "2.0",
      rawPath: "/api/x",
      rawQueryString: "y=1",
      isBase64Encoded: true,
      body: Buffer.from('{"a":1}').toString("base64"),
      headers: { authorization: "Bearer t" },
      requestContext: { http: { method: "POST", path: "/api/x" } },
    });
  });

  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const keptIn = async (jobsDir: string) => (await readdir(jobsDir).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
  const startJob = (receivedAt: number) => ({ kind: "start", candidate: { issueId: "id-1", action: "update" }, deliveryId: "d-1", baseUrl: "http://localhost:8080", receivedAt }) as const;

  it("runs a job a moment later, and a job that fails twice more, then lets it go", async () => {
    let tries = 0;
    const notes: string[] = [];
    const jobs = keptJobs({
      dir: path.join(dir, "jobs"),
      run: async () => {
        tries += 1;
        throw new Error("boom");
      },
      note: (line) => notes.push(line),
      retryMs: [5, 5],
    });
    await jobs.enqueue({ kind: "watch" } as never);
    expect(tries).toBe(0);
    await until(() => tries >= 3 && notes.some((line) => line.includes("for the last time")));
    expect(tries).toBe(3);
    expect(notes.at(-1)).toContain("for the last time");
    await until(async () => (await keptIn(path.join(dir, "jobs"))).length === 0);
    expect(await keptIn(path.join(dir, "jobs"))).toEqual([]);
  });

  it("keeps a job on the data volume before the hand-over returns, and removes it once it is done", async () => {
    const jobsDir = path.join(dir, "jobs");
    let release: () => void = () => undefined;
    const ran: unknown[] = [];
    const jobs = keptJobs({
      dir: jobsDir,
      run: async (job) => {
        ran.push(job);
        await new Promise<void>((resolve) => (release = resolve));
      },
      note: () => undefined,
    });
    await jobs.enqueue(startJob(NOW));
    // Kept, before it has even begun: a stop now loses nothing.
    const [name] = await keptIn(jobsDir);
    expect(JSON.parse(await readFile(path.join(jobsDir, name!), "utf8"))).toMatchObject({ v: 1, tries: 0, job: { kind: "start", deliveryId: "d-1" } });
    expect((await stat(path.join(jobsDir, name!))).mode & 0o777).toBe(0o600);
    await until(() => ran.length === 1);
    // Running: its try is counted, and the tick does not take it up a second time.
    expect(JSON.parse(await readFile(path.join(jobsDir, name!), "utf8"))).toMatchObject({ tries: 1 });
    expect(await jobs.takeUp()).toBe(0);
    release();
    await until(async () => (await keptIn(jobsDir)).length === 0);
    expect(await keptIn(jobsDir)).toEqual([]);
    expect(ran).toHaveLength(1);
  });

  it("refuses the hand-over when the job cannot be kept, so that the caller knows nothing was handed over", async () => {
    const blocked = path.join(dir, "not-a-folder");
    await writeFile(blocked, "x");
    const jobs = keptJobs({ dir: blocked, run: async () => undefined, note: () => undefined });
    await expect(jobs.enqueue(startJob(NOW))).rejects.toThrow();
  });

  it("takes up after a start what a stop cut short: a job not yet tried counts from then, one tried keeps its time and its tries", async () => {
    const jobsDir = path.join(dir, "jobs");
    // The first process: the hand-over returns, then it stops before the job runs, and while another runs.
    let now = NOW;
    const first = keptJobs({ dir: jobsDir, run: () => new Promise(() => undefined), note: () => undefined, now: () => now });
    await first.enqueue(startJob(NOW));
    await settle();
    now = NOW + 1;
    await writeFile(path.join(jobsDir, `${(NOW - 5).toString(36).padStart(9, "0")}-${"0".repeat(12)}.json`), JSON.stringify({ v: 1, tries: 0, job: { ...startJob(NOW - 5), deliveryId: "d-0" } }));
    // The same job (tried once, as above) is still kept; the hand-made one never was tried.
    expect(await keptIn(jobsDir)).toHaveLength(2);

    // The next start, an hour later.
    const later = NOW + 60 * 60_000;
    const ran: { deliveryId: string; receivedAt: number }[] = [];
    const second = keptJobs({ dir: jobsDir, run: async (job) => void ran.push(job as never), note: () => undefined, now: () => later });
    expect(await second.takeUp()).toBe(2);
    expect(await second.takeUp()).toBe(0);
    await until(() => ran.length === 2);
    // Both run, each as its own try, so in either order. The one never tried is not late for the stop; the one tried asks for the very same worker again.
    expect([...ran].sort((a, b) => a.deliveryId.localeCompare(b.deliveryId))).toEqual([
      expect.objectContaining({ deliveryId: "d-0", receivedAt: later }),
      expect.objectContaining({ deliveryId: "d-1", receivedAt: NOW }),
    ]);
    await until(async () => (await keptIn(jobsDir)).length === 0);
    expect(await keptIn(jobsDir)).toEqual([]);
  });

  it("holds what it is handed while the install stops, for the next start, as handed over then", async () => {
    // A run its worker's stop starts again must not start a new worker as the install goes down.
    const jobsDir = path.join(dir, "jobs");
    let stopping = true;
    const ran: { receivedAt: number }[] = [];
    let now = NOW;
    const jobs = keptJobs({ dir: jobsDir, run: async (job) => void ran.push(job as never), note: () => undefined, now: () => now, held: async () => stopping });
    await jobs.enqueue(startJob(NOW));
    await settle();
    expect(ran).toEqual([]);
    expect(await keptIn(jobsDir)).toHaveLength(1);
    // A tick while it still stops takes nothing up.
    expect(await jobs.takeUp()).toBe(1);
    await settle();
    expect(ran).toEqual([]);
    // Back an hour later: not late for the wait.
    stopping = false;
    now = NOW + 60 * 60_000;
    expect(await jobs.takeUp()).toBe(1);
    await until(async () => ran.length === 1 && (await keptIn(jobsDir)).length === 0);
    expect(ran).toEqual([expect.objectContaining({ receivedAt: NOW + 60 * 60_000 })]);
  });

  it("does not take up a job whose every try a stop cut short, nor one it cannot read", async () => {
    const jobsDir = path.join(dir, "jobs");
    await mkdir(jobsDir, { recursive: true });
    await writeFile(path.join(jobsDir, `a1-${"1".repeat(12)}.json`), JSON.stringify({ v: 1, tries: 3, job: startJob(NOW) }));
    await writeFile(path.join(jobsDir, `a2-${"2".repeat(12)}.json`), "{not json");
    await writeFile(path.join(jobsDir, `a3-${"3".repeat(12)}.json`), JSON.stringify({ v: 1, tries: 2, job: startJob(NOW) }));
    const notes: string[] = [];
    const ran: unknown[] = [];
    const jobs = keptJobs({ dir: jobsDir, run: async (job) => void ran.push(job), note: (line) => notes.push(line), retryMs: [5, 5] });
    expect(await jobs.takeUp()).toBe(1);
    await until(async () => ran.length === 1 && (await keptIn(jobsDir)).length === 0);
    expect(notes.join("\n")).toContain("its 3 tries were cut short");
    expect(notes.join("\n")).toContain("could not be read");
    expect(await keptIn(jobsDir)).toEqual([]);
  });

  it("serves the bucket's signed addresses: an upload of the size signed, and the download", async () => {
    const files = new FileStore({ root: dir, signingKey: Buffer.alloc(32, 1), serviceBase: "http://127.0.0.1" });
    const server = createServer((request, response) => void serveFile(files, request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const call = (method: string, address: string, body?: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
        const url = new URL(address, `http://127.0.0.1:${port}`);
        const sent = httpRequest({ host: "127.0.0.1", port, method, path: `${url.pathname}${url.search}`, headers }, (got) => {
          const chunks: Buffer[] = [];
          got.on("data", (chunk: Buffer) => chunks.push(chunk));
          got.on("end", () => resolve({ status: got.statusCode ?? 0, text: Buffer.concat(chunks).toString(), headers: got.headers }));
        });
        sent.on("error", reject);
        sent.end(body);
      });
    const put = await files.uploadUrl("transcripts/t.txt", "text/plain", 60, { bytes: 5 });
    expect((await call("PUT", put, "hello!", { "content-type": "text/plain", "content-length": "6" })).status).toBe(403);
    expect((await call("PUT", put, "hello", { "content-type": "text/html", "content-length": "5" })).status).toBe(403);
    expect((await call("PUT", put, "hello", { "content-type": "text/plain", "content-length": "5" })).status).toBe(200);
    const get = await files.downloadUrl("transcripts/t.txt", 60);
    const got = await call("GET", get);
    expect(got).toMatchObject({ status: 200, text: "hello" });
    expect(got.headers["content-security-policy"]).toContain("sandbox");
    expect(got.headers["content-disposition"]).toBe("attachment");
    expect((await call("GET", get.replace("transcripts/t.txt", "transcripts/u.txt"))).status).toBe(403);
    expect((await call("GET", "/files/transcripts/t.txt")).status).toBe(403);
    server.close();
  });
});

describe("Linear without a webhook", () => {
  const ticket = (id: string, key: string, stateType = "unstarted") => ({ id, identifier: key, title: `Ticket ${key}`, url: `https://linear.example/${key}`, updatedAt: new Date(NOW).toISOString(), stateType, notes: [] });

  function polled(webhook = "") {
    const made = setup();
    const objects = taggedObjects();
    made.deps.ui.ops = new Proxy(made.deps.ui.ops, { get: (target, name) => (name === "writes" ? objects : Reflect.get(target, name)) }) as OpsPort;
    const secrets = made.deps.secrets;
    made.deps.secrets = async (options) => ({ ...(await secrets(options)), linearWebhookSecret: webhook });
    (made.deps as { publicBaseUrl?: string }).publicBaseUrl = "http://localhost:8080";
    return { ...made, objects };
  }

  it("records what is labelled at the first look and starts none, then starts each ticket labelled since", async () => {
    const { deps, world, jobs, objects, asked } = polled();
    world.board = [ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toContain("1 labelled ticket(s) already there, none started");
    expect(jobs).toEqual([]);
    expect(asked).toContain("linear board ENG autopilot");

    world.board = [ticket("id-2", "ENG-2"), ticket("id-1", "ENG-1"), ticket("id-3", "ENG-3", "completed")] as never;
    expect(await pollLinear(deps)).toContain("ENG-2 handed to the start job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "start", candidate: { issueId: "id-2", action: "update" }, baseUrl: "http://localhost:8080" });
    const delivery = (jobs[0] as { deliveryId: string }).deliveryId;
    expect(delivery).toMatch(/^[0-9a-f]{64}$/);

    // Looked at again: nothing new, nothing written.
    const before = JSON.stringify(objects.saved.get(POLL_KEY));
    expect(await pollLinear(deps)).toBe("");
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(objects.saved.get(POLL_KEY))).toBe(before);

    // Its label taken off, then put back: started again.
    world.board = [ticket("id-1", "ENG-1")] as never;
    await pollLinear(deps);
    world.board = [ticket("id-2", "ENG-2"), ticket("id-1", "ENG-1")] as never;
    await pollLinear(deps);
    expect(jobs).toHaveLength(2);
  });

  it("forgets nothing while the board is full: a ticket missing from it may only be older", async () => {
    const { deps, world, jobs } = polled();
    const full = Array.from({ length: POLL_TICKETS }, (_, i) => ticket(`id-${i}`, `ENG-${i}`));
    world.board = [ticket("old", "ENG-999"), ...full.slice(0, POLL_TICKETS - 1)] as never;
    await pollLinear(deps);
    world.board = full as never;
    await pollLinear(deps);
    expect(jobs.map((job) => (job as { candidate: { issueId: string } }).candidate.issueId)).toEqual([`id-${POLL_TICKETS - 1}`]);
    world.board = [ticket("old", "ENG-999"), ...full.slice(0, POLL_TICKETS - 1)] as never;
    await pollLinear(deps);
    expect(jobs).toHaveLength(1);
  });

  it("of two looks at the same moment, the ticket is one delivery, which starts one run", async () => {
    const { deps, world, jobs } = polled();
    world.board = [] as never;
    await pollLinear(deps);
    world.board = [ticket("id-9", "ENG-9")] as never;
    await Promise.all([pollLinear(deps), pollLinear(deps)]);
    expect(new Set(jobs.map((job) => (job as { deliveryId: string }).deliveryId)).size).toBe(1);
  });

  it("marks no ticket seen whose start was not handed over: the next look hands it over, as the same delivery", async () => {
    const { deps, world, jobs, objects } = polled();
    world.board = [ticket("id-1", "ENG-1")] as never;
    await pollLinear(deps);
    // The hand-over fails once, as it does when the API stops between the look and the hand-over.
    const enqueue = deps.enqueue;
    let refuse = true;
    deps.enqueue = async (job) => {
      if (refuse) throw new Error("not handed over");
      await enqueue(job);
    };
    world.board = [ticket("id-2", "ENG-2"), ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toBe("");
    expect(jobs).toEqual([]);
    expect(objects.saved.get(POLL_KEY)).toMatchObject({ handing: [{ id: "id-2", key: "ENG-2", since: new Date(NOW).toISOString() }] });

    refuse = false;
    expect(await pollLinear(deps)).toContain("ENG-2 handed to the start job");
    expect(jobs).toEqual([expect.objectContaining({ kind: "start", candidate: expect.objectContaining({ issueId: "id-2" }), receivedAt: NOW })]);
    expect(objects.saved.get(POLL_KEY)).not.toHaveProperty("handing");
    // Handed over once: nothing more.
    expect(await pollLinear(deps)).toBe("");
    expect(jobs).toHaveLength(1);
  });

  it("hands over again what a look that stopped left, unless its label was taken off since", async () => {
    const { deps, world, jobs, objects } = polled();
    const since = new Date(NOW - 60_000).toISOString();
    // As a look left it that stopped after its write and before its hand-overs.
    objects.saved.set(POLL_KEY, {
      v: 1,
      team: "ENG",
      seen: { "id-1": since, "id-2": since },
      handing: [
        { id: "id-1", key: "ENG-1", since },
        { id: "id-2", key: "ENG-2", since },
      ],
    });
    world.board = [ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toContain("ENG-1 handed to the start job");
    expect(jobs).toEqual([expect.objectContaining({ candidate: expect.objectContaining({ issueId: "id-1" }), receivedAt: NOW - 60_000 })]);
    const delivery = createHash("sha256").update(`linear-poll\nid-1\n${since}`).digest("hex");
    expect(jobs[0]).toMatchObject({ deliveryId: delivery });
    expect(objects.saved.get(POLL_KEY)).toEqual({ v: 1, team: "ENG", seen: { "id-1": since } });
  });

  it("reads a record from before tickets waited to be handed over", async () => {
    const { deps, world, jobs, objects } = polled();
    const since = new Date(NOW - 60_000).toISOString();
    objects.saved.set(POLL_KEY, { v: 1, team: "ENG", seen: { "id-1": since } });
    world.board = [ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toBe("");
    world.board = [ticket("id-2", "ENG-2"), ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toContain("ENG-2 handed to the start job");
    expect(jobs).toHaveLength(1);
  });

  it("looks at nothing while the webhook brings every change", async () => {
    const { deps, world, jobs, asked } = polled("a-signing-secret");
    world.board = [ticket("id-1", "ENG-1")] as never;
    expect(await pollLinear(deps)).toBe("");
    expect(asked).toEqual([]);
    expect(jobs).toEqual([]);
  });
});

describe("Test the runner", () => {
  const RUN = "0a0a0a0a0a0a";
  const doc = (over: Partial<RunnerCheckDoc> = {}): RunnerCheckDoc => ({ v: 1, runId: RUN, startedAt: new Date(NOW).toISOString(), by: "octo-cat", taskArn: "docker:task/x", ...over });
  const report = {
    at: new Date(NOW).toISOString(),
    control: "http://api:8080",
    landed: true,
    steps: [
      { id: "saves" as const, ok: true, detail: "Writable at /mnt/autopilot" },
      { id: "files" as const, ok: true, detail: "An upload was taken" },
      { id: "tools" as const, ok: true, detail: "All there" },
      { id: "claude" as const, ok: false, detail: "Not saved yet" },
    ],
  };

  it("shows each step as it happens, and a token not saved yet as a note", () => {
    expect(checkView(null, null, NOW, "docker").state).toBe("none");
    const starting = checkView(doc(), null, NOW, "docker");
    expect(starting.state).toBe("running");
    expect(starting.steps.map((step) => step.state)).toEqual(["waiting", "waiting", "waiting", "waiting", "waiting", "waiting", "waiting"]);
    const reached = checkView(doc({ reachedAt: new Date(NOW).toISOString() }), { lastStatus: "RUNNING" }, NOW, "docker");
    expect(reached.steps.slice(0, 2).map((step) => step.state)).toEqual(["done", "done"]);
    const reported = checkView(doc({ reachedAt: new Date(NOW).toISOString(), report }), { lastStatus: "RUNNING" }, NOW, "docker");
    expect(reported.state).toBe("running");
    const ended = checkView(doc({ reachedAt: new Date(NOW).toISOString(), report }), { lastStatus: "STOPPED" }, NOW, "docker");
    expect(ended.state).toBe("passed");
    expect(ended.steps.find((step) => step.id === "claude")?.state).toBe("note");
    expect(ended.steps.at(-1)).toMatchObject({ name: "Worker ended", state: "done", detail: "Its container was removed." });
  });

  it("fails a test whose worker could not start, never called, or never reported", () => {
    const failed = checkView(doc(), { lastStatus: "STOPPED", stopCode: "TaskFailedToStart", stoppedReason: "The worker could not start: no such network" }, NOW, "docker");
    expect(failed.state).toBe("failed");
    expect(failed.steps[0]).toMatchObject({ state: "failed", detail: "The worker could not start: no such network" });
    const silent = checkView(doc(), { lastStatus: "STOPPED", stopCode: "EssentialContainerExited" }, NOW, "docker");
    expect(silent.steps[1]).toMatchObject({ state: "failed" });
    expect(checkView(doc(), null, NOW + CHECK_LOST_MS + 1, "aws").state).toBe("failed");
    const notLanded = checkView(doc({ reachedAt: "x", report: { ...report, landed: false } }), { lastStatus: "STOPPED" }, NOW, "docker");
    expect(notLanded.steps.find((step) => step.id === "files")?.state).toBe("failed");
  });

  it("on Kubernetes, says its job was removed, and saves the install chose not to have are a note", () => {
    const noDisk = { ...report, steps: report.steps.map((step) => (step.id === "saves" ? { ...step, ok: false, detail: "No saves disk is mounted" } : step)) };
    const kube = checkView(doc({ reachedAt: new Date(NOW).toISOString(), report: noDisk }), { lastStatus: "STOPPED" }, NOW, "kubernetes", { noSaves: true });
    expect(kube.state).toBe("passed");
    expect(kube.runtime).toBe("kubernetes");
    expect(kube.steps.find((step) => step.id === "saves")).toMatchObject({ state: "note", detail: expect.stringContaining("Off for this install") });
    expect(kube.steps.at(-1)).toMatchObject({ state: "done", detail: "Its job is removed within a minute." });
    // An install that has saves, and a worker that cannot write them: a failure.
    expect(checkView(doc({ reachedAt: new Date(NOW).toISOString(), report: noDisk }), { lastStatus: "STOPPED" }, NOW, "kubernetes").state).toBe("failed");
  });

  it("starts one worker, gives it an upload, reads the upload back, and keeps its report", async () => {
    const { deps, launches } = setup();
    const files = new FileStore({ root: dir, signingKey: Buffer.alloc(32, 2), serviceBase: "http://api:8080", now: () => NOW });
    deps.ui.ops = new Proxy(deps.ui.ops, { get: (target, name) => (name === "checks" ? files : Reflect.get(target, name)) }) as OpsPort;
    (deps as { publicBaseUrl?: string }).publicBaseUrl = "http://localhost:8080";
    const call = { deps, request: { host: "localhost:8080" }, who: { login: "octo-cat", id: 1, role: "admin" } } as unknown as WebCall;

    const started = await startRunnerCheck(call);
    expect(started.statusCode).toBe(200);
    const { runId } = JSON.parse(started.body) as { runId: string };
    expect(launches).toHaveLength(1);
    expect(launches[0]!.environment).toMatchObject({ AUTOPILOT_TASK_KIND: "runner-check", AUTOPILOT_CONTROL_URL: "http://localhost:8080" });
    expect(verifyTaskToken(launches[0]!.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, Math.floor(NOW / 1000))).toMatchObject({ kind: "runner-check", runId });
    // One at a time.
    expect((await startRunnerCheck(call)).statusCode).toBe(409);

    const claims = { v: 1, kind: "runner-check", runId, exp: 0 } as RunnerCheckClaims;
    const task = (route: "/runs/input" | "/runs/result" | "/runs/token", body?: unknown) => handleRunnerCheckTask({ route, claims, token: "t", body, deps });
    expect((await task("/runs/token")).statusCode).toBe(403);
    const input = JSON.parse((await task("/runs/input")).body) as { text: string; upload: { url: string; bytes: number } };
    expect(input.upload.url.startsWith(`http://api:8080/files/${CHECK_FILE_KEY}?`)).toBe(true);
    async function* body() {
      yield Buffer.from(input.text);
    }
    expect(await files.writeFrom(CHECK_FILE_KEY, body(), { maxBytes: 100, exactBytes: input.upload.bytes })).toBe("written");
    expect((await task("/runs/result", { control: "http://api:8080", steps: report.steps })).statusCode).toBe(200);
    // Once.
    expect((await task("/runs/result", { control: "http://api:8080", steps: report.steps })).statusCode).toBe(409);
    const kept = (await files.getJson(CHECK_KEY)) as RunnerCheckDoc;
    expect(kept.report).toMatchObject({ control: "http://api:8080", landed: true });
    expect(kept.reachedAt).toBeDefined();
  });

  it("refuses a report that is not one, and a worker of another test", async () => {
    const { deps } = setup();
    const files = new FileStore({ root: dir, signingKey: Buffer.alloc(32, 2), serviceBase: "http://api:8080", now: () => NOW });
    deps.ui.ops = new Proxy(deps.ui.ops, { get: (target, name) => (name === "checks" ? files : Reflect.get(target, name)) }) as OpsPort;
    await files.putJson(CHECK_KEY, doc());
    const claims = (runId: string) => ({ v: 1, kind: "runner-check", runId, exp: 0 }) as RunnerCheckClaims;
    expect((await handleRunnerCheckTask({ route: "/runs/input", claims: claims("ffffffffffff"), token: "t", body: undefined, deps })).statusCode).toBe(409);
    expect((await handleRunnerCheckTask({ route: "/runs/result", claims: claims(RUN), token: "t", body: { steps: [] }, deps })).statusCode).toBe(400);
  });
});

/** Keeps the type checker honest about what the server hands the handler. */
export type { Deps };
