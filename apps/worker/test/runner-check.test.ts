import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isBucketUrl, isControlUrl } from "../src/control";
import { runRunnerCheck, type RunnerCheckInput } from "../src/modes/runner-check";

/** Test the runner, as the worker does it; and the addresses a worker on Docker may call. */

let shared: string;
beforeEach(async () => {
  shared = await mkdtemp(path.join(tmpdir(), "ap-runner-check-"));
});
afterEach(async () => {
  await rm(shared, { recursive: true, force: true });
});

const DOCKER = { AUTOPILOT_RUNTIME: "docker", AUTOPILOT_CONTROL_URL: "http://api:8080" };

describe("the addresses a worker calls", () => {
  it("sends the run token only to a function URL, or on Docker to the API on the install's network", () => {
    expect(isControlUrl("https://abc123.lambda-url.us-east-1.on.aws", {})).toBe(true);
    expect(isControlUrl("http://api:8080", {})).toBe(false);
    expect(isControlUrl("http://api:8080", DOCKER)).toBe(true);
    expect(isControlUrl("http://api:8080/runs", DOCKER)).toBe(false);
    expect(isControlUrl("file:///etc/passwd", DOCKER)).toBe(false);
    // On Kubernetes, the API's Service in the cluster.
    const kube = { AUTOPILOT_RUNTIME: "kubernetes", AUTOPILOT_CONTROL_URL: "http://autopilot-api:8080" };
    expect(isControlUrl("http://autopilot-api:8080", kube)).toBe(true);
    expect(isControlUrl("http://autopilot-api.autopilot.svc.cluster.local:8080", kube)).toBe(true);
    expect(isBucketUrl("http://autopilot-api:8080/files/config/x?sig=1", kube)).toBe(true);
    expect(isControlUrl("http://autopilot-api:8080", { AUTOPILOT_RUNTIME: "nomad" })).toBe(false);
  });

  it("uploads only to S3, or on Docker to the API's own files", () => {
    expect(isBucketUrl("https://bucket.s3.us-east-1.amazonaws.com/transcripts/x", {})).toBe(true);
    expect(isBucketUrl("http://api:8080/files/transcripts/x?sig=1", {})).toBe(false);
    expect(isBucketUrl("http://api:8080/files/transcripts/x?sig=1", DOCKER)).toBe(true);
    expect(isBucketUrl("http://elsewhere:8080/files/transcripts/x", DOCKER)).toBe(false);
    expect(isBucketUrl("http://api:8080/runs/result", DOCKER)).toBe(false);
  });
});

describe("Test the runner, in the worker", () => {
  function input(over: Partial<RunnerCheckInput> = {}) {
    const reported: unknown[] = [];
    const uploads: { url: string; headers: Record<string, string>; body: string }[] = [];
    const steps: string[] = [];
    const made: RunnerCheckInput = {
      control: {
        input: async () => ({ text: "Autopilot runner check 0a\n", upload: { url: "http://api:8080/files/config/runner-check.txt?sig=1", contentType: "text/plain", bytes: 26 } }),
        result: async (result) => void reported.push(result),
      },
      log: { step: (message) => void steps.push(message) },
      env: { ...DOCKER, AUTOPILOT_SHARED_DIR: shared },
      claudeTokenGiven: false,
      path: "/usr/local/bin:/usr/bin",
      usersReady: true,
      upload: async (url, headers, body) => {
        uploads.push({ url, headers, body: Buffer.isBuffer(body) ? body.toString() : "file" });
        return { ok: true, status: 200 };
      },
      canRun: async () => true,
      ...over,
    };
    return { made, reported, uploads, steps };
  }

  it("checks the saves disk, the upload and the tools, says whether Claude's token was given, and reports", async () => {
    const { made, reported, uploads } = input();
    expect(await runRunnerCheck(made)).toBe(0);
    expect(uploads).toEqual([
      { url: "http://api:8080/files/config/runner-check.txt?sig=1", headers: { "content-type": "text/plain", "content-length": "26" }, body: "Autopilot runner check 0a\n" },
    ]);
    expect(reported).toEqual([
      {
        control: "http://api:8080",
        steps: [
          { id: "saves", ok: true, detail: `Writable at ${shared}` },
          { id: "files", ok: true, detail: "An upload was taken" },
          { id: "tools", ok: true, detail: "git, Node, Claude Code and Codex, and the users that keep them apart" },
          { id: "claude", ok: false, detail: "Not saved yet: runs need it. Add it in Settings, Connectors." },
        ],
      },
    ]);
    // The saves disk is left as it was.
    expect(await readdir(shared)).toEqual([]);
  });

  it("says what is missing, and ends as failed", async () => {
    const { made, reported } = input({
      env: DOCKER,
      canRun: async (file) => !file.endsWith("/codex"),
      usersReady: false,
      upload: async () => ({ ok: false, status: 403 }),
    });
    expect(await runRunnerCheck(made)).toBe(1);
    const steps = (reported[0] as { steps: { id: string; ok: boolean; detail: string }[] }).steps;
    expect(steps.find((step) => step.id === "saves")).toMatchObject({ ok: false, detail: expect.stringContaining("No saves disk") });
    expect(steps.find((step) => step.id === "files")).toMatchObject({ ok: false, detail: "The bucket refused the upload (403)." });
    expect(steps.find((step) => step.id === "tools")).toMatchObject({ ok: false, detail: "Missing: Codex, the agent's and the reviewer's users" });
  });

  it("on kubernetes with no saves disk, reports it and still ends as passed", async () => {
    const kube = { AUTOPILOT_RUNTIME: "kubernetes", AUTOPILOT_CONTROL_URL: "http://autopilot-api:8080" };
    const { made, reported } = input({
      env: kube,
      control: {
        input: async () => ({ text: "autopilot", upload: { url: "http://autopilot-api:8080/files/transcripts/x?sig=1", contentType: "text/plain", bytes: 9 } }),
        result: async (result) => void reported.push(result),
      },
      upload: async () => ({ ok: true, status: 200 }),
    });
    expect(await runRunnerCheck(made)).toBe(0);
    const steps = (reported[0] as { steps: { id: string; ok: boolean; detail: string }[] }).steps;
    expect(steps.find((step) => step.id === "saves")).toMatchObject({ ok: false, detail: expect.stringContaining("No saves disk") });
    // Elsewhere a missing saves disk is a failure of the runner.
    const docker = input({ env: DOCKER, upload: async () => ({ ok: true, status: 200 }) });
    expect(await runRunnerCheck(docker.made)).toBe(1);
  });

  it("uploads nowhere but Autopilot's own files", async () => {
    const { made, uploads, reported } = input({
      control: {
        input: async () => ({ text: "x", upload: { url: "http://elsewhere.example/upload", contentType: "text/plain", bytes: 1 } }),
        result: async (result) => void reported.push(result),
      },
    });
    await runRunnerCheck(made);
    expect(uploads).toEqual([]);
    expect((reported[0] as { steps: { id: string; detail: string }[] }).steps[1]).toMatchObject({ id: "files", detail: "The upload address is not one of Autopilot's." });
  });

  it("ends without a report when Autopilot cannot be reached", async () => {
    const { made, reported, steps } = input({
      control: {
        input: async () => {
          throw new Error("connect ECONNREFUSED");
        },
        result: async (result) => void reported.push(result),
      },
    });
    expect(await runRunnerCheck(made)).toBe(1);
    expect(reported).toEqual([]);
    expect(steps.at(-1)).toContain("could not be reached");
  });
});
