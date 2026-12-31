import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GetSecretValueCommand, PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyedSecret, TokenSecret } from "../src/aws-sm";
import { CREATED_GRACE_MS, DockerEngine, DockerRunner, INSTALL_STOP_CODE, LABELS, STOPPING_HOLD_MS, demultiplex, nanosOf } from "../src/docker";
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
  status: "created" | "running" | "exited" | "dead";
  exitCode: number;
  created: string;
  finished?: string;
  /** Docker's last error of the container: a failed removal's, once one failed. */
  error?: string;
  logs: string[];
  waiters: ServerResponse[];
}

/** Something a call waits for, and how long at most. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const within = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([opened, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  };
  return { open, within };
}

class StandInDocker {
  readonly boxes = new Map<string, Box>();
  readonly calls: string[] = [];
  images = new Set(["example/worker:latest"]);
  failStart = false;
  /** The container is made, and the answer never reaches the caller. */
  loseCreateAnswer = false;
  /** What happens while a container is being stopped, before it ends: its worker reports, say. */
  onStop?: (name: string) => Promise<void>;
  /**
   * Containers whose next stops fail, by name: how many more do, and whether the container ends
   * all the same (the answer is lost, not the stop).
   */
  readonly failStop = new Map<string, { times: number; endsAnyway?: boolean }>();
  /**
   * Containers whose next removals fail, by name, and how many more do. As Docker does, a failed
   * removal leaves the container dead, with the removal's error as its own, and Docker no longer
   * gives a dead container's logs.
   */
  readonly failRemove = new Map<string, number>();
  /**
   * A container that two tidy away at once, by name, the second a step behind the first: its read
   * of the log is answered only once the first has removed the container, and that removal waits
   * until the read was asked for, so that the second saw the container ended before it was gone.
   * Neither waits longer than a few seconds: a tidying that never comes holds nothing up for good.
   */
  twoAtOnce?: string;
  private logReads = 0;
  private readonly secondAsked = gate();
  private readonly firstRemoved = gate();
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
      if (this.loseCreateAnswer) return void response.destroy();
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
          State: { Status: box.status, ExitCode: box.exitCode, OOMKilled: false, Error: box.error ?? "", StartedAt: box.created, FinishedAt: box.finished ?? "0001-01-01T00:00:00Z" },
        });
      case "POST wait":
        if (box.status === "exited") return this.send(response, 200, { StatusCode: box.exitCode });
        box.waiters.push(response);
        return;
      case "GET logs": {
        if (box.status === "dead") return this.send(response, 409, { message: "can not get logs from container which is dead or marked for removal" });
        if (box.name === this.twoAtOnce && ++this.logReads === 2) {
          this.secondAsked.open();
          await this.firstRemoved.within(4_000);
        }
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
        if ((this.failStop.get(box.name)?.times ?? 0) > 0) {
          const failing = this.failStop.get(box.name)!;
          failing.times -= 1;
          if (failing.endsAnyway) this.end(box.name, 143);
          return this.send(response, 500, { message: "the engine is busy" });
        }
        await this.onStop?.(box.name);
        this.end(box.name, 143);
        return this.send(response, 204);
      case "DELETE ":
        if ((this.failRemove.get(box.name) ?? 0) > 0) {
          this.failRemove.set(box.name, this.failRemove.get(box.name)! - 1);
          box.status = "dead";
          box.error = "unable to remove filesystem: unlinkat /var/lib/docker/containers/x/mounts/shm: device or resource busy";
          return this.send(response, 500, { message: box.error });
        }
        if (box.name === this.twoAtOnce) await this.secondAsked.within(3_000);
        this.boxes.delete(box.name);
        if (box.name === this.twoAtOnce) this.firstRemoved.open();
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

  it("stops every worker of its own install at once, as the install's stop and not a person's, and leaves none on the network", async () => {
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
    // A person stopped this one already, its mark as a person's Stop has always been kept (the time
    // alone): theirs it stays.
    const stoppedByPerson = await start("dfdfdfdfdfdf");
    const personTask = stoppedByPerson.split("/").pop()!;
    await mkdir(path.join(dir, "workers"), { recursive: true });
    await writeFile(path.join(dir, "workers", `${personTask}.stop`), new Date().toISOString());
    // While each is being stopped, its worker reports, and is read as stopped by the install.
    const asItStops: unknown[] = [];
    docker.onStop = async (name) => void asItStops.push(await runner.describe(`docker:task/${name.replace("autopilot-worker-", "")}`));
    expect(await runner.stopAll(1_000)).toBe(3);
    expect(docker.calls.filter((call) => call.endsWith("/stop"))).toHaveLength(3);
    expect([...docker.boxes.keys()]).toEqual(["autopilot-worker-other"]);
    expect(asItStops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lastStatus: "RUNNING", stopCode: INSTALL_STOP_CODE }),
        expect.objectContaining({ lastStatus: "RUNNING", stopCode: "UserInitiated" }),
      ]),
    );
    // Each the install's stop ends, its log kept: not a person's Stop.
    for (const arn of [first, second]) {
      expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE, stoppedReason: "Autopilot was stopped or upgraded", exitCode: 143 });
      expect((await runner.read(arn.split("/").pop()!))?.lines.map((line) => line.message)).toEqual(["worker started"]);
    }
    expect(await runner.describe(stoppedByPerson)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated" });
    expect(await runner.describe(done)).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 0 });
    // Nothing left to stop.
    docker.onStop = undefined;
    expect(await runner.stopAll(1_000)).toBe(0);
  });

  it("is stopping from the start of its stop until the API starts again, or a stop that did not go through is old", async () => {
    let now = Date.now();
    const timed = new DockerRunner({
      engine: new DockerEngine(path.join(dir, "d.sock")),
      image: "example/worker:latest",
      recordsDir: path.join(dir, "workers"),
      install: "autopilot",
      workerEnvironment: async () => workerEnv,
      now: () => now,
    });
    expect(await timed.installStopping()).toBe(false);
    await timed.stopAll(1_000);
    expect(await timed.installStopping()).toBe(true);
    await timed.installStarted();
    expect(await timed.installStopping()).toBe(false);
    await timed.stopAll(1_000);
    now += STOPPING_HOLD_MS + 1_000;
    expect(await timed.installStopping()).toBe(false);
    // Its mark sits with the workers' records, and is not taken for one.
    expect(await timed.recentTasks()).toEqual([]);
  });

  it("stops a worker started while the others stop, so that none is left on the network", async () => {
    await start("efefefefefef");
    let late: string | null = null;
    docker.onStop = async () => {
      if (late === null) late = await start("fafafafafafa");
    };
    expect(await runner.stopAll(1_000)).toBe(2);
    expect(docker.boxes.size).toBe(0);
    expect(await runner.describe(late!)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE });
  });

  it("tries a worker whose stop failed again, counts only the workers Docker says have ended, and keeps a person's Stop theirs", async () => {
    const once = (await start("abababababab")).split("/").pop()!;
    const fine = (await start("bcbcbcbcbcbc")).split("/").pop()!;
    const lost = (await start("cdcdcdcdcdcd")).split("/").pop()!;
    const person = (await start("dededededede")).split("/").pop()!;
    await mkdir(path.join(dir, "workers"), { recursive: true });
    await writeFile(path.join(dir, "workers", `${person}.stop`), new Date().toISOString());
    const name = (taskId: string) => `autopilot-worker-${taskId}`;
    // One fails once; one's answer is lost though it ends; a person's Stop fails once too.
    docker.failStop.set(name(once), { times: 1 });
    docker.failStop.set(name(lost), { times: 1, endsAnyway: true });
    docker.failStop.set(name(person), { times: 1 });
    // The one that ended is tidied away by its own end and by the next round, the two at once.
    docker.twoAtOnce = name(lost);
    expect(await runner.stopAll(1_000)).toBe(4);
    const stops = (taskId: string) => docker.calls.filter((call) => call === `POST /containers/${name(taskId)}/stop`).length;
    expect([stops(once), stops(fine), stops(lost), stops(person)]).toEqual([2, 1, 1, 2]);
    expect(docker.boxes.size).toBe(0);
    for (const taskId of [once, fine, lost]) {
      expect(await runner.describe(`docker:task/${taskId}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE });
    }
    // Tried twice, the person's is still theirs: the install wrote no mark of its own over it.
    expect(await runner.describe(`docker:task/${person}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated" });
  });

  it("keeps who stopped a worker that two tidy away at once: the slower, finding the mark of the stop gone with the faster, goes by what was kept", async () => {
    // The API and `stop-workers`, a process of its own: two runners on the same socket and records.
    const make = () =>
      new DockerRunner({
        engine: new DockerEngine(path.join(dir, "d.sock")),
        image: "example/worker:latest",
        recordsDir: path.join(dir, "workers"),
        install: "autopilot",
        workerEnvironment: async () => workerEnv,
        watch: false,
      });
    const [api, other] = [make(), make()];
    const arn = await api.launch({ issueKey: "ENG-42", clientToken: "run-bdbdbdbdbdbd", environment: { AUTOPILOT_RUN_ID: "bdbdbdbdbdbd" } });
    const taskId = arn.split("/").pop()!;
    const name = `autopilot-worker-${taskId}`;
    // A person's Stop: the worker ends, the mark of who asked beside its record-to-be.
    expect(await api.stopRun(taskId, "bdbdbdbdbdbd", "Stopped in a test")).toMatchObject({ kind: "stopped" });
    expect(await api.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated" });
    docker.twoAtOnce = name;
    await Promise.all([api.sweep(), other.sweep()]);
    // Both saw it ended and read its log; the slower kept its record after the faster took the mark.
    expect(docker.calls.filter((call) => call === `GET /containers/${name}/logs`)).toHaveLength(2);
    expect(docker.calls.filter((call) => call === `DELETE /containers/${name}`)).toHaveLength(2);
    expect(docker.boxes.size).toBe(0);
    for (const runner of [api, other]) {
      expect(await runner.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "Task stopped by user", exitCode: 143 });
    }
  }, 15_000);

  it("gives up on a worker whose stop keeps failing after its rounds, and does not count it", async () => {
    const stuck = (await start("efefefefefef")).split("/").pop()!;
    const fine = (await start("fafafafafafa")).split("/").pop()!;
    const lines: string[] = [];
    const counted = new DockerRunner({
      engine: new DockerEngine(path.join(dir, "d.sock")),
      image: "example/worker:latest",
      recordsDir: path.join(dir, "workers"),
      install: "autopilot",
      workerEnvironment: async () => workerEnv,
      say: (line) => lines.push(line),
    });
    // Its last stop's answer is lost, though it ends: a last look counts it and tidies it away.
    const third = (await start("acacacacacac")).split("/").pop()!;
    docker.failStop.set(`autopilot-worker-${stuck}`, { times: Number.POSITIVE_INFINITY });
    docker.failStop.set(`autopilot-worker-${third}`, {
      times: 3,
      get endsAnyway() {
        return this.times === 0;
      },
    });
    expect(await counted.stopAll(1_000)).toBe(2);
    expect(docker.calls.filter((call) => call === `POST /containers/autopilot-worker-${stuck}/stop`)).toHaveLength(3);
    expect(docker.calls.filter((call) => call === `POST /containers/autopilot-worker-${third}/stop`)).toHaveLength(3);
    expect([...docker.boxes.keys()]).toEqual([`autopilot-worker-${stuck}`]);
    expect(await counted.describe(`docker:task/${fine}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE });
    expect(await counted.describe(`docker:task/${third}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE });
    expect(lines).toContain("1 worker could not be stopped and is still running");
  });

  /** A runner as the install's stop makes it (stop-workers): it watches no worker's end. */
  const stopper = (say?: (line: string) => void) =>
    new DockerRunner({
      engine: new DockerEngine(path.join(dir, "d.sock")),
      image: "example/worker:latest",
      recordsDir: path.join(dir, "workers"),
      install: "autopilot",
      workerEnvironment: async () => workerEnv,
      watch: false,
      ...(say ? { say } : {}),
    });
  const launchOn = async (on: DockerRunner, runId: string) =>
    (await on.launch({ issueKey: "ENG-42", clientToken: `run-${runId}`, environment: { AUTOPILOT_RUN_ID: runId } })).split("/").pop()!;
  const removals = (taskId: string) => docker.calls.filter((call) => call === `DELETE /containers/autopilot-worker-${taskId}`).length;

  it("removes in its next round a worker whose removal failed, its record the same and its mark gone, a person's Stop still theirs", async () => {
    const lines: string[] = [];
    const install = stopper((line) => lines.push(line));
    const flaky = await launchOn(install, "abcabcabcabc");
    const person = await launchOn(install, "bcdbcdbcdbcd");
    const fine = await launchOn(install, "cdecdecdecde");
    docker.boxes.get(`autopilot-worker-${flaky}`)!.logs.push(`${new Date().toISOString()} saved, and stopping`);
    await mkdir(path.join(dir, "workers"), { recursive: true });
    await writeFile(path.join(dir, "workers", `${person}.stop`), new Date().toISOString());
    // The removal of two fails once, as a busy engine's does: their records are kept, their marks taken.
    docker.failRemove.set(`autopilot-worker-${flaky}`, 1);
    docker.failRemove.set(`autopilot-worker-${person}`, 1);
    expect(await install.stopAll(1_000)).toBe(3);
    expect([removals(flaky), removals(person), removals(fine)]).toEqual([2, 2, 1]);
    expect(docker.boxes.size).toBe(0);
    for (const taskId of [flaky, fine]) {
      const described = await install.describe(`docker:task/${taskId}`);
      expect(described).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE, stoppedReason: "Autopilot was stopped or upgraded", exitCode: 143 });
      expect(described).not.toHaveProperty("containerReason");
    }
    expect(await install.describe(`docker:task/${person}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "Task stopped by user", exitCode: 143 });
    expect(await install.describe(`docker:task/${person}`)).not.toHaveProperty("containerReason");
    // The log kept by the first try is the one kept: the second could not read it again.
    expect((await install.read(flaky))?.lines.map((line) => line.message)).toEqual(["worker started", "saved, and stopping"]);
    expect((await readdir(path.join(dir, "workers"))).filter((file) => file.endsWith(".stop"))).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("says once, and does not throw, when a worker's container cannot be removed at all; the others are stopped and removed", async () => {
    const lines: string[] = [];
    const install = stopper((line) => lines.push(line));
    const stuck = await launchOn(install, "defdefdefdef");
    const fine = await launchOn(install, "efaefaefaefa");
    docker.failRemove.set(`autopilot-worker-${stuck}`, Number.POSITIVE_INFINITY);
    // Its stop went through: it counts as stopped.
    expect(await install.stopAll(1_000)).toBe(2);
    // Tried in each of the three rounds and in the last look; the other, once.
    expect([removals(stuck), removals(fine)]).toEqual([4, 1]);
    expect([...docker.boxes.keys()]).toEqual([`autopilot-worker-${stuck}`]);
    expect(await install.describe(`docker:task/${stuck}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE, exitCode: 143 });
    expect(await install.describe(`docker:task/${fine}`)).toMatchObject({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE, exitCode: 143 });
    expect(lines).toEqual([expect.stringMatching(/^A worker that ended could not be removed: Docker answered 500: unable to remove filesystem/)]);
  });

  it("says how a worker ended as its first tidy kept it when its removal failed, not by the removal's error", async () => {
    const quiet = stopper();
    const arn = await quiet.launch({ issueKey: "ENG-42", clientToken: "run-fbfbfbfbfbfb", environment: { AUTOPILOT_RUN_ID: "fbfbfbfbfbfb" } });
    const taskId = arn.split("/").pop()!;
    const name = `autopilot-worker-${taskId}`;
    docker.end(name, 1);
    docker.failRemove.set(name, 1);
    expect(await quiet.sweep()).toBe("");
    // Left dead, with the removal's error as its own: that is not why the worker ended.
    expect(docker.boxes.get(name)).toMatchObject({ status: "dead", error: expect.stringContaining("unable to remove filesystem") });
    const described = await quiet.describe(arn);
    expect(described).toMatchObject({ lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1, runId: "fbfbfbfbfbfb" });
    expect(described).not.toHaveProperty("containerReason");
    const listed = (await quiet.recentTasks()).find((one) => one.taskId === taskId);
    // The next tidy keeps the same, and removes it.
    expect(await quiet.sweep()).toBe("1 ended worker(s) removed");
    expect(docker.boxes.size).toBe(0);
    expect(await quiet.describe(arn)).toEqual(described);
    expect((await quiet.recentTasks()).find((one) => one.taskId === taskId)).toEqual(listed);
    expect((await quiet.read(taskId))?.lines.map((line) => line.message)).toEqual(["worker started"]);
  });

  it("starts a worker its own launch made and never started, when the same launch comes again", async () => {
    // The answer to the create is lost, as when the API stops between the create and the start.
    docker.loseCreateAnswer = true;
    await expect(start("adadadadadad")).rejects.toThrow();
    const [name] = [...docker.boxes.keys()];
    expect(docker.boxes.get(name!)!.status).toBe("created");
    docker.loseCreateAnswer = false;
    const arn = await start("adadadadadad");
    expect(docker.boxes.get(name!)!.status).toBe("running");
    expect(await runner.describe(arn)).toMatchObject({ lastStatus: "RUNNING", runId: "adadadadadad" });
    // Once started, the same launch again starts nothing more.
    const starts = docker.calls.filter((call) => call.endsWith("/start")).length;
    expect(await start("adadadadadad")).toBe(arn);
    expect(docker.calls.filter((call) => call.endsWith("/start"))).toHaveLength(starts);
    // Its end is watched, as a worker's own launch watches it.
    docker.end(name!, 0);
    for (let i = 0; i < 50 && docker.boxes.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(docker.boxes.size).toBe(0);
  });

  it("says a worker made and never started failed to start, and removes it: it no longer counts as running", async () => {
    let now = Date.now();
    const timed = new DockerRunner({
      engine: new DockerEngine(path.join(dir, "d.sock")),
      image: "example/worker:latest",
      recordsDir: path.join(dir, "workers"),
      install: "autopilot",
      workerEnvironment: async () => workerEnv,
      now: () => now,
    });
    docker.loseCreateAnswer = true;
    const failed = await timed.launch({ issueKey: "ENG-42", clientToken: "run-aeaeaeaeaeae", environment: { AUTOPILOT_RUN_ID: "aeaeaeaeaeae" } }).catch(() => null);
    expect(failed).toBeNull();
    docker.loseCreateAnswer = false;
    const [name] = [...docker.boxes.keys()];
    const arn = `docker:task/${name!.replace("autopilot-worker-", "")}`;
    expect(await timed.countRunning()).toBe(1);
    // Within the grace, a launch may still start it.
    await timed.sweep();
    expect(docker.boxes.size).toBe(1);
    now += CREATED_GRACE_MS + 1_000;
    expect(await timed.sweep()).toContain("1 ended worker(s) removed");
    expect(docker.boxes.size).toBe(0);
    expect(await timed.countRunning()).toBe(0);
    expect(await timed.findForIssue("ENG-42")).toEqual([]);
    expect(await timed.describe(arn)).toMatchObject({ lastStatus: "STOPPED", stopCode: "TaskFailedToStart", runId: "aeaeaeaeaeae" });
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
