import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GetSecretValueCommand, PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyedSecret, TokenSecret } from "../src/aws-sm";
import { DockerEngine, DockerRunner, LABELS, demultiplex, nanosOf } from "../src/docker";
import { FileSecrets, SECRET_KEY_FILE, installSecretKey, type SecretsClient } from "../src/file-secrets";
import { FileStore, etagOf, wholeBucket } from "../src/file-store";
import { lineMatcher } from "../src/log-filter";
import { ObjectStore } from "../src/s3";

/**
 * Autopilot without AWS (AUTOPILOT_RUNTIME=docker): the bucket as files on a volume, the secrets
 * encrypted beside them, and the runner on the Docker socket, each answering as its AWS piece does.
 */

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ap-selfhost-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const KEY = Buffer.alloc(32, 7);

function store(now = () => Date.now()) {
  return new FileStore({ root: path.join(dir, "objects"), signingKey: KEY, serviceBase: "http://api:8080", now });
}

async function* chunks(...parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield Buffer.from(part);
}

describe("the bucket as files", () => {
  it("keeps JSON under the bucket's keys, and says nothing is there as S3 does", async () => {
    const files = store();
    expect(await files.getJson("config/settings.json")).toBeNull();
    await files.putJson("config/settings.json", { paused: false });
    expect(await files.getJson("config/settings.json")).toEqual({ paused: false });
    // A key and a folder of the same name live side by side, as they do in a bucket.
    await files.putJson("config/settings.json/inner.json", { more: 1 });
    expect(await files.getJson("config/settings.json")).toEqual({ paused: false });
    expect(await files.sizeOf("config/settings.json")).toBeGreaterThan(0);
    expect(await files.sizeOf("config/none.json")).toBeNull();
    await expect(files.getJson("../etc/passwd")).rejects.toThrow();
    await expect(files.putJson("config/../../x.json", {})).rejects.toThrow();
  });

  it("writes on a condition: a token per version, and null when the condition fails", async () => {
    const files = store();
    const first = await files.putJsonIf("config/doc.json", { n: 1 }, { ifNoneMatch: "*" });
    expect(first).not.toBeNull();
    expect(await files.putJsonIf("config/doc.json", { n: 9 }, { ifNoneMatch: "*" })).toBeNull();
    const read = await files.getJsonTagged("config/doc.json");
    expect(read).toEqual({ value: { n: 1 }, etag: first });
    const second = await files.putJsonIf("config/doc.json", { n: 2 }, { ifMatch: first! });
    expect(second).not.toBeNull();
    expect(second).not.toEqual(first);
    expect(await files.putJsonIf("config/doc.json", { n: 3 }, { ifMatch: first! })).toBeNull();
    expect(await files.putJsonIf("config/none.json", { n: 3 }, { ifMatch: first! })).toBeNull();
    // The token is the content's: the same after a restart.
    expect((await store().getJsonTagged("config/doc.json"))?.etag).toBe(second);
  });

  it("lets exactly one of two writers racing on one key win", async () => {
    for (let round = 0; round < 20; round++) {
      const one = store();
      const two = store();
      const key = `config/race-${round}.json`;
      const base = await one.putJsonIf(key, { n: 0 }, { ifNoneMatch: "*" });
      const results = await Promise.all([one.putJsonIf(key, { by: "one" }, { ifMatch: base! }), two.putJsonIf(key, { by: "two" }, { ifMatch: base! })]);
      expect(results.filter((tag) => tag !== null)).toHaveLength(1);
      const won = results[0] !== null ? "one" : "two";
      expect(await one.getJson(key)).toEqual({ by: won });
      // And two creating at once: one makes it.
      const made = await Promise.all([one.putJsonIf(`${key}.new`, { by: "one" }, { ifNoneMatch: "*" }), two.putJsonIf(`${key}.new`, { by: "two" }, { ifNoneMatch: "*" })]);
      expect(made.filter((tag) => tag !== null)).toHaveLength(1);
    }
  });

  it("leaves no lock behind, and takes over one left by a process that died", async () => {
    let now = Date.now();
    const files = store(() => now);
    await files.putJson("config/a.json", { n: 1 });
    const folder = path.dirname(files.fileOf("config/a.json"));
    expect((await readdir(folder)).filter((name) => name.endsWith("lock"))).toEqual([]);
    await writeFile(`${files.fileOf("config/a.json")}lock`, "dead");
    now += 60_000;
    await files.putJson("config/a.json", { n: 2 });
    expect(await files.getJson("config/a.json")).toEqual({ n: 2 });
  });

  it("signs addresses for one key, one way, for a while, and checks them", async () => {
    let now = 1_000_000;
    const files = store(() => now);
    const put = await files.uploadUrl("transcripts/run.jsonl", "application/x-ndjson", 60, { bytes: 5 });
    expect(put.startsWith("http://api:8080/files/transcripts/run.jsonl?")).toBe(true);
    const url = new URL(put);
    expect(files.checkAddress("PUT", url.pathname, url.search)).toEqual({ op: "put", key: "transcripts/run.jsonl", contentType: "application/x-ndjson", bytes: 5 });
    // Not for a read, not for another key, not once it has run out, not changed.
    expect(files.checkAddress("GET", url.pathname, url.search)).toBeNull();
    expect(files.checkAddress("PUT", "/files/transcripts/other.jsonl", url.search)).toBeNull();
    expect(files.checkAddress("PUT", url.pathname, url.search.replace("n=5", "n=6"))).toBeNull();
    now += 61_000;
    expect(files.checkAddress("PUT", url.pathname, url.search)).toBeNull();

    // A browser's address is on the page's own host; a worker's on the install's network.
    const page = await files.downloadUrl("transcripts/run.jsonl", 60);
    expect(page.startsWith("/files/transcripts/run.jsonl?")).toBe(true);
    const worker = await files.downloadUrl("transcripts/run.jsonl", 60, { reader: "service" });
    expect(worker.startsWith("http://api:8080/files/")).toBe(true);
  });

  it("takes an upload only of the size it was signed for, and serves it back", async () => {
    const files = store();
    expect(await files.writeFrom("transcripts/a.txt", chunks("hel", "lo"), { maxBytes: 10, exactBytes: 5 })).toBe("written");
    expect(Buffer.from((await files.getBytes("transcripts/a.txt", 100))!).toString()).toBe("hello");
    expect(await files.writeFrom("transcripts/b.txt", chunks("hello!"), { maxBytes: 10, exactBytes: 5 })).toBe("wrong size");
    expect(await files.writeFrom("transcripts/b.txt", chunks("x".repeat(20)), { maxBytes: 10 })).toBe("too large");
    expect(await files.getBytes("transcripts/b.txt", 100)).toBeNull();
    const lines: string[] = [];
    await files.writeFrom("transcripts/c.jsonl", chunks("one\ntw", "o\nthree"), { maxBytes: 100 });
    await files.readLines("transcripts/c.jsonl", (line) => void lines.push(line), { maxBytes: 1_000 });
    expect(lines).toEqual(["one", "two", "three"]);
    const open = await files.openForReading("transcripts/a.txt");
    expect(open?.bytes).toBe(5);
    (open?.stream as unknown as { destroy(): void }).destroy();
  });

  it("is taken where the bucket is, and a stand-in is not", () => {
    expect(wholeBucket(store())).not.toBeNull();
    expect(wholeBucket(new ObjectStore("bucket"))).not.toBeNull();
    expect(wholeBucket({ getJson: async () => null })).toBeNull();
    expect(etagOf("x")).toMatch(/^"[0-9a-f]{32}"$/);
  });
});

describe("the secrets, encrypted on the volume", () => {
  const secretsDir = () => path.join(dir, "secrets");

  it("keeps each version, and reads them back as Secrets Manager answers", async () => {
    let now = Date.parse("2026-12-01T00:00:00Z");
    const secrets = new FileSecrets(secretsDir(), KEY, () => now);
    await expect(secrets.send(new GetSecretValueCommand({ SecretId: "autopilot/worker" }))).rejects.toMatchObject({ name: "ResourceNotFoundException" });
    await secrets.send(new PutSecretValueCommand({ SecretId: "autopilot/worker", SecretString: JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: "sample-one" }) }));
    now += 1_000;
    await secrets.send(new PutSecretValueCommand({ SecretId: "autopilot/worker", SecretString: JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: "sample-two" }) }));
    const latest = (await secrets.send(new GetSecretValueCommand({ SecretId: "autopilot/worker" }))) as { SecretString: string; VersionId: string };
    expect(JSON.parse(latest.SecretString)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sample-two" });
    expect(await secrets.names()).toEqual(["autopilot/worker"]);

    // Nothing on disk says the value.
    const files = await readdir(secretsDir());
    for (const file of files) expect(await readFile(path.join(secretsDir(), file), "utf8")).not.toContain("sample-two");
    expect((await stat(path.join(secretsDir(), files[0]!))).mode & 0o777).toBe(0o600);
  });

  it("is read and changed by the same classes that read Secrets Manager", async () => {
    const client = new FileSecrets(secretsDir(), KEY) as unknown as SecretsClient;
    const control = new KeyedSecret("autopilot/control", client);
    expect(await control.current(["RUN_TOKEN_KEY"])).toBeNull();
    await control.change({ RUN_TOKEN_KEY: "k".repeat(40) }, { required: [] });
    expect((await control.current(["RUN_TOKEN_KEY"]))?.values.RUN_TOKEN_KEY).toBe("k".repeat(40));
    const tokens = new TokenSecret("autopilot/mcp", client);
    expect(tokens).toBeDefined();
  });

  it("refuses another key, and a file changed on disk", async () => {
    const secrets = new FileSecrets(secretsDir(), KEY);
    await secrets.send(new PutSecretValueCommand({ SecretId: "autopilot/control", SecretString: "{\"A\":\"1\"}" }));
    const other = new FileSecrets(secretsDir(), Buffer.alloc(32, 9));
    await expect(other.send(new GetSecretValueCommand({ SecretId: "autopilot/control" }))).rejects.toThrow();

    const [file] = await readdir(secretsDir());
    const full = path.join(secretsDir(), file!);
    const doc = JSON.parse(await readFile(full, "utf8")) as { versions: { data: string }[] };
    const data = Buffer.from(doc.versions[0]!.data, "base64");
    data[0] = data[0]! ^ 1;
    doc.versions[0]!.data = data.toString("base64");
    await writeFile(full, JSON.stringify(doc));
    await expect(secrets.send(new GetSecretValueCommand({ SecretId: "autopilot/control" }))).rejects.toThrow();
  });

  it("makes the install's key once, saved with mode 0600, and says so in one line without it", async () => {
    const said: string[] = [];
    const key = await installSecretKey(undefined, dir, (line) => said.push(line));
    expect(key).toHaveLength(32);
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain(key.toString("base64"));
    expect((await stat(path.join(dir, SECRET_KEY_FILE))).mode & 0o777).toBe(0o600);
    expect(await installSecretKey(undefined, dir, (line) => said.push(line))).toEqual(key);
    expect(said).toHaveLength(1);
    // One given in the environment wins; a wrong one is refused.
    expect(await installSecretKey(KEY.toString("base64"), dir, () => undefined)).toEqual(KEY);
    await expect(installSecretKey("c2hvcnQ=", dir, () => undefined)).rejects.toThrow("32 bytes");
  });
});

describe("CloudWatch's filter patterns, on the workers' own logs", () => {
  it("matches terms, either-or terms, and JSON fields", () => {
    expect(lineMatcher('?", branch " ?": planning "')("Run 1: planning the change")).toBe(true);
    expect(lineMatcher('?", branch " ?": planning "')("nothing here")).toBe(false);
    const ends = lineMatcher('{ $.kind = "end" || $.seq = 1 }');
    expect(ends('{"kind":"end","seq":9}')).toBe(true);
    expect(ends('note {"kind":"step","seq":1}')).toBe(true);
    expect(ends('{"kind":"step","seq":2}')).toBe(false);
    expect(lineMatcher('{ $.runId = "abc" }')('{"runId":"abc"}')).toBe(true);
    expect(lineMatcher("error -flaky")("an error")).toBe(true);
    expect(lineMatcher("error -flaky")("a flaky error")).toBe(false);
  });
});

/**
 * A stand-in for Docker Engine's API on a Unix socket: what the runner asks of it, kept in memory.
 * A container "runs" until the test ends it.
 */
interface Box {
  id: string;
  name: string;
  spec: { Image: string; Env: string[]; Labels: Record<string, string>; HostConfig: Record<string, unknown> };
  status: "created" | "running" | "exited";
  exitCode: number;
  created: string;
  finished?: string;
  logs: string[];
  waiters: ServerResponse[];
}

class StandInDocker {
  readonly boxes = new Map<string, Box>();
  readonly calls: string[] = [];
  images = new Set(["example/worker:latest"]);
  failStart = false;
  server: Server;

  constructor() {
    this.server = createServer((request, response) => void this.answer(request, response));
  }

  listen(socket: string) {
    return new Promise<void>((resolve) => this.server.listen(socket, resolve));
  }

  close() {
    for (const box of this.boxes.values()) for (const waiter of box.waiters) waiter.end("{}");
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  end(name: string, code = 0) {
    const box = this.boxes.get(name)!;
    box.status = "exited";
    box.exitCode = code;
    box.finished = new Date().toISOString();
    for (const waiter of box.waiters.splice(0)) waiter.end(JSON.stringify({ StatusCode: code }));
  }

  private send(response: ServerResponse, status: number, body?: unknown) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body === undefined ? "" : JSON.stringify(body));
  }

  private async answer(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const url = new URL(request.url ?? "/", "http://docker");
    this.calls.push(`${request.method} ${url.pathname}`);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && url.pathname === "/containers/create") {
      const spec = JSON.parse(Buffer.concat(chunks).toString()) as Box["spec"];
      if (!this.images.has(spec.Image)) return this.send(response, 404, { message: `No such image: ${spec.Image}` });
      const name = url.searchParams.get("name")!;
      if (this.boxes.has(name)) return this.send(response, 409, { message: "Conflict. The container name is already in use" });
      this.boxes.set(name, { id: name, name, spec, status: "created", exitCode: 0, created: new Date().toISOString(), logs: [], waiters: [] });
      return this.send(response, 201, { Id: name });
    }
    if (request.method === "POST" && url.pathname === "/images/create") {
      this.images.add(`${url.searchParams.get("fromImage")}:${url.searchParams.get("tag")}`);
      return this.send(response, 200, { status: "Downloaded" });
    }
    if (request.method === "GET" && url.pathname === "/containers/json") {
      const filters = JSON.parse(url.searchParams.get("filters") ?? "{}") as { label?: string[] };
      const [label, value] = (filters.label?.[0] ?? "").split("=");
      const list = [...this.boxes.values()]
        .filter((box) => !label || box.spec.Labels[label!] === value)
        .map((box) => ({ Id: box.id, Names: [`/${box.name}`], Labels: box.spec.Labels, State: box.status }));
      return this.send(response, 200, list);
    }
    const box = parts[0] === "containers" ? this.boxes.get(parts[1] ?? "") : undefined;
    if (!box) return this.send(response, 404, { message: "No such container" });
    const action = `${request.method} ${parts[2] ?? ""}`;
    switch (action) {
      case "POST start":
        if (this.failStart) return this.send(response, 500, { message: "failed to set up the container's network" });
        box.status = "running";
        box.logs.push(`${new Date().toISOString()} worker started`);
        return this.send(response, 204);
      case "GET json":
        return this.send(response, 200, {
          Id: box.id,
          Name: `/${box.name}`,
          Created: box.created,
          Config: { Labels: box.spec.Labels },
          State: { Status: box.status, ExitCode: box.exitCode, OOMKilled: false, StartedAt: box.created, FinishedAt: box.finished ?? "0001-01-01T00:00:00Z" },
        });
      case "POST wait":
        if (box.status === "exited") return this.send(response, 200, { StatusCode: box.exitCode });
        box.waiters.push(response);
        return;
      case "GET logs": {
        // Framed as Docker frames a container's output without a terminal: an 8-byte head per part.
        const text = Buffer.from(box.logs.map((line) => `${line}\n`).join(""));
        const head = Buffer.alloc(8);
        head[0] = 1;
        head.writeUInt32BE(text.length, 4);
        response.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" });
        response.end(Buffer.concat([head, text]));
        return;
      }
      case "POST kill":
        this.end(box.name, url.searchParams.get("signal") === "SIGKILL" ? 137 : 143);
        return this.send(response, 204);
      case "POST stop":
        // Docker answers once the container has ended; 304 when it had already.
        if (box.status !== "running") return this.send(response, 304);
        this.end(box.name, 143);
        return this.send(response, 204);
      case "DELETE ":
        this.boxes.delete(box.name);
        return this.send(response, 204);
      default:
        return this.send(response, 404, { message: `not in the stand-in: ${action}` });
    }
  }
}

describe("the runner on the Docker socket", () => {
  let docker: StandInDocker;
  let runner: DockerRunner;
  const workerEnv = { CLAUDE_CODE_OAUTH_TOKEN: "sample-token" };

  beforeEach(async () => {
    docker = new StandInDocker();
    const socket = path.join(dir, "d.sock");
    await docker.listen(socket);
    runner = new DockerRunner({
      engine: new DockerEngine(socket),
      image: "example/worker:latest",
      network: "autopilot",
      savesVolume: "autopilot-saves",
      recordsDir: path.join(dir, "workers"),
      install: "autopilot",
      workerEnvironment: async () => workerEnv,
      controlAddress: { public: "http://localhost:8080", service: "http://api:8080" },
    });
  });
  afterEach(async () => {
    await docker.close();
  });

  const start = (runId: string, extra: Record<string, string> = {}) =>
    runner.launch({
      issueKey: "ENG-42",
      clientToken: `run-${runId}`,
      environment: { AUTOPILOT_RUN_ID: runId, AUTOPILOT_CONTROL_URL: "http://localhost:8080", ...extra },
    });

  it("starts a worker as ECS starts a task: the same environment, the network, the saves, its labels", async () => {
    const arn = await start("aaaaaaaaaaaa");
    const taskId = arn.split("/").pop()!;
    expect(taskId).toMatch(/^[0-9a-f]{32}$/);
    const box = docker.boxes.get(`autopilot-worker-${taskId}`)!;
    expect(box.spec.Env).toEqual(
      expect.arrayContaining([
        "CLAUDE_CODE_OAUTH_TOKEN=sample-token",
        "AUTOPILOT_RUN_ID=aaaaaaaaaaaa",
        // The API's address on the install's network, not the one people open.
        "AUTOPILOT_CONTROL_URL=http://api:8080",
        "AUTOPILOT_RUNTIME=docker",
        "AUTOPILOT_SHARED_DIR=/mnt/autopilot",
      ]),
    );
    expect(box.spec.HostConfig).toMatchObject({ NetworkMode: "autopilot", Mounts: [{ Type: "volume", Source: "autopilot-saves", Target: "/mnt/autopilot" }] });
    expect(box.spec.Labels[LABELS.install]).toBe("autopilot");
    expect(box.spec.Labels[LABELS.startedBy]).toBe("autopilot/eng-42");
    expect(await runner.countRunning()).toBe(1);
    expect(await runner.findForIssue("ENG-42")).toEqual([arn]);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "RUNNING", runId: "aaaaaaaaaaaa" });
    expect((await runner.recentTasks()).map((task) => task.taskId)).toEqual([taskId]);
  });

  it("starts one worker for one client token, and refuses the token for another request", async () => {
    const arn = await start("bbbbbbbbbbbb");
    expect(await start("bbbbbbbbbbbb")).toBe(arn);
    await expect(start("bbbbbbbbbbbb", { AUTOPILOT_TASK_KIND: "draft" })).rejects.toMatchObject({ name: "LaunchConflict" });
    expect(docker.boxes.size).toBe(1);
  });

  it("pulls an image it does not have", async () => {
    docker.images.clear();
    await start("cccccccccccc");
    expect(docker.calls).toContain("POST /images/create");
    expect(docker.boxes.size).toBe(1);
  });

  it("keeps an ended worker's log and record, removes its container, and remembers it as ECS does", async () => {
    const arn = await start("dddddddddddd");
    const taskId = arn.split("/").pop()!;
    docker.boxes.get(`autopilot-worker-${taskId}`)!.logs.push(`${new Date().toISOString()} {"runId":"dddddddddddd","kind":"end","seq":3}`);
    docker.end(`autopilot-worker-${taskId}`, 0);
    // Its end is seen as it happens; the tick's sweep catches any that were missed.
    for (let i = 0; i < 50 && docker.boxes.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await runner.sweep();
    expect(docker.boxes.size).toBe(0);
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 0 });
    expect(await runner.countRunning()).toBe(0);
    const page = await runner.read(taskId);
    expect(page?.lines.map((line) => line.message)).toEqual(["worker started", '{"runId":"dddddddddddd","kind":"end","seq":3}']);
    expect(await runner.findTask("dddddddddddd", 0)).toBe(taskId);
    const found = await runner.search({ pattern: '{ $.kind = "end" }', since: 0 } as never);
    expect(found.lines).toHaveLength(1);
    // The same token after it ended is the same task, as ECS answers within the hour.
    expect(await start("dddddddddddd")).toBe(arn);
    expect(docker.boxes.size).toBe(0);
  });

  it("stops a run when asked: told first, and its container removed once it ends", async () => {
    const arn = await start("eeeeeeeeeeee");
    const taskId = arn.split("/").pop()!;
    expect(await runner.stopRun(taskId, "ffffffffffff", "")).toMatchObject({ kind: "refused", why: "other_run" });
    expect(await runner.stopRun(taskId, "eeeeeeeeeeee", "Stopped from Autopilot")).toMatchObject({ kind: "stopped" });
    expect(docker.calls).toContain(`POST /containers/autopilot-worker-${taskId}/kill`);
    for (let i = 0; i < 50 && docker.boxes.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated" });
  });

  it("stops every worker of its own install at once, as Stop does, and leaves none on the network", async () => {
    const first = await start("acacacacacac");
    const second = await start("bdbdbdbdbdbd");
    const done = await start("cececececece");
    docker.end(`autopilot-worker-${done.split("/").pop()!}`, 0);
    // Another install's worker on the same Docker is not touched.
    docker.boxes.set("autopilot-worker-other", {
      id: "other",
      name: "autopilot-worker-other",
      spec: { Image: "example/worker:latest", Env: [], Labels: { [LABELS.install]: "another", [LABELS.taskId]: "f".repeat(32) }, HostConfig: {} },
      status: "running",
      exitCode: 0,
      created: new Date().toISOString(),
      logs: [],
      waiters: [],
    } as never);
    expect(await runner.stopAll(1_000)).toBe(2);
    expect(docker.calls.filter((call) => call.endsWith("/stop"))).toHaveLength(2);
    expect([...docker.boxes.keys()]).toEqual(["autopilot-worker-other"]);
    // Each as a person's Stop ends it, its log kept.
    for (const arn of [first, second]) {
      expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", exitCode: 143 });
      expect((await runner.read(arn.split("/").pop()!))?.lines.map((line) => line.message)).toEqual(["worker started"]);
    }
    expect(await runner.describe(done)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 0 });
    // Nothing left to stop.
    expect(await runner.stopAll(1_000)).toBe(0);
  });

  it("says a worker that could not start failed to start, as ECS does", async () => {
    docker.failStart = true;
    const arn = await start("abababababab");
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "TaskFailedToStart" });
    expect(docker.boxes.size).toBe(0);
  });

  it("reads Docker's framed logs and its times to the nanosecond", () => {
    const head = Buffer.alloc(8);
    head[0] = 2;
    head.writeUInt32BE(3, 4);
    expect(demultiplex(Buffer.concat([head, Buffer.from("abc")]))).toBe("abc");
    expect(demultiplex(Buffer.from("plain text"))).toBe("plain text");
    expect(nanosOf("2026-12-01T00:00:01.000000005Z")).toBe(BigInt(Date.parse("2026-12-01T00:00:01Z")) * 1_000_000n + 5n);
    expect(nanosOf("yesterday")).toBeNull();
  });
});
