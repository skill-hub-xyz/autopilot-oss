import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TASK_KINDS } from "@autopilot/core";
import { controlClient, taskControlClient } from "../src/control";
import type { Exec, ExecOptions, ExecResult } from "../src/exec";
import { RunLog } from "../src/log";
import { MODES } from "../src/modes";
import {
  NO_SCANNER_USER,
  closedFolder,
  closedOnTheWay,
  layOut,
  readOut,
  runScanner,
  scannerEnv,
  scannerOf,
  stopScanners,
  type ScannerHost,
} from "../src/security/scanner";

/**
 * What Security lays out in the worker: the scanners' own user, a mode
 * for each of the two tasks, and what they say to the control function. The scanners
 * themselves, and what each mode does, have tests of their own.
 */

let root: string;

beforeEach(() => {
  // Under /tmp, open to all on Linux and macOS alike, and opened itself: a user of the scanners'
  // own must be able to pass through every folder above its own (layOut checks that), and the
  // system's folder for temporary files is closed on macOS.
  root = realpathSync(mkdtempSync(path.join("/tmp", "autopilot-security-")));
  chmodSync(root, 0o755);
  mkdirSync(path.join(root, "work"), { mode: 0o700 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const DONE: ExecResult = { code: 0, signal: null, stdout: "", raw: Buffer.alloc(0), stderr: "", timedOut: false, truncated: false };

/** Every program that would have been started, and how. Nothing is started. */
function recorded(answer: (command: string) => ExecResult = () => DONE) {
  const calls: { command: string; args: readonly string[]; options: ExecOptions }[] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push({ command, args, options });
    return answer(command);
  };
  return { exec, calls };
}

const NOW = 1_800_000_000_000;

function host(change: Partial<ScannerHost> = {}): ScannerHost & { calls: ReturnType<typeof recorded>["calls"] } {
  const { exec, calls } = recorded();
  return {
    exec,
    calls,
    log: new RunLog(Date.now, () => undefined),
    path: "/usr/local/bin:/usr/bin:/bin",
    scanner: { uid: 1004, gid: 1004, home: "/home/scanner" },
    deadlineAt: NOW + 10 * 60_000,
    now: () => NOW,
    ...change,
  };
}

describe("the scanners' own user", () => {
  it("is required: without it nothing is scanned as anybody else", async () => {
    const without = host({ scanner: undefined });
    expect(() => scannerOf(without)).toThrow(NO_SCANNER_USER);
    await expect(layOut(without, path.join(root, "work"))).rejects.toThrow(NO_SCANNER_USER);
    expect(() => scannerEnv(without, { out: "/work/out" })).toThrow(NO_SCANNER_USER);
    await expect(runScanner(without, { tree: "/t", data: "/d", out: "/o" }, "trivy", [], { timeoutMs: 1_000 })).rejects.toThrow(NO_SCANNER_USER);
    expect(without.calls).toEqual([]);
  });

  it("gets one folder of its own, beside a tree and the data it can only read", async () => {
    const work = path.join(root, "work");
    const with1004 = host();
    const folders = await layOut(with1004, work);
    expect(folders).toEqual({ tree: path.join(work, "tree"), data: path.join(work, "data"), out: path.join(work, "out") });
    const mode = (folder: string) => statSync(folder).mode & 0o777;
    // Others pass through the task's folder and read the tree and the data; only `out` is closed to them.
    expect(mode(work)).toBe(0o755);
    expect(mode(folders.tree)).toBe(0o755);
    expect(mode(folders.data)).toBe(0o755);
    expect(mode(folders.out)).toBe(0o700);
    expect(existsSync(path.join(folders.out, "tmp"))).toBe(true);
    // Only `out` is handed over, and nothing else.
    expect(with1004.calls.map((call) => [call.command, ...call.args])).toEqual([["chown", "-R", "1004:1004", folders.out]]);
    expect(with1004.calls[0]!.options.uid).toBeUndefined();
  });

  it("cannot be shut out of its folder by one above it: the closed folder is named, and nothing is handed over", async () => {
    // A task's work folder as main.ts makes it, closed, and the scan's folder under it.
    const task = path.join(root, "run-closed");
    mkdirSync(task, { mode: 0o700 });
    mkdirSync(path.join(task, "scan"), { mode: 0o700 });
    expect(await closedOnTheWay(task)).toBe(task);
    const closed = host();
    await expect(layOut(closed, path.join(task, "scan"))).rejects.toThrow(closedFolder(task));
    expect(closed.calls).toEqual([]);
    expect(existsSync(path.join(task, "scan", "out"))).toBe(false);
    // Opened, as the scan opens it, everything from the scanners' folder up to / is open.
    chmodSync(task, 0o755);
    expect(await closedOnTheWay(path.join(task, "scan"))).toBeNull();
    await layOut(closed, path.join(task, "scan"));
    expect(closed.calls).toHaveLength(1);
  });

  it("is not handed a folder where everything runs as one user, and says so when the handing over fails", async () => {
    const same = host({ scanner: { home: path.join(root, "home") } });
    await layOut(same, path.join(root, "work"));
    expect(same.calls).toEqual([]);

    mkdirSync(path.join(root, "work-2"), { mode: 0o700 });
    const failing = recorded(() => ({ ...DONE, code: 1, stderr: "chown: invalid user" }));
    await expect(layOut(host({ exec: failing.exec }), path.join(root, "work-2"))).rejects.toThrow(
      "The scanners' folder could not be handed to their user.",
    );
  });

  it("has an environment written out for it, with nothing to take in it", () => {
    const env = scannerEnv(host(), { out: "/work/run-1/out" }, { TRIVY_OFFLINE_SCAN: "true", HOME: "/root", PATH: "/tmp" });
    expect(env).toEqual({
      TRIVY_OFFLINE_SCAN: "true",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/home/scanner",
      LANG: "C.UTF-8",
      TMPDIR: "/work/run-1/out/tmp",
      NO_COLOR: "1",
    });
    for (const name of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "TRIVY_GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CODEX_API_KEY",
      "AUTOPILOT_RUN_TOKEN",
      "SEMGREP_APP_TOKEN",
      "OPENAI_APIKEY",
      "DB_PASSWORD",
      "https_proxy",
      "HTTPS_PROXY",
      "NO_PROXY",
    ]) {
      expect(() => scannerEnv(host(), { out: "/o" }, { [name]: "x" }), name).toThrow(`A scanner is not given ${name}.`);
    }
  });

  it("runs each scanner as that user, in the tree, within the time there is", async () => {
    const one = host();
    const folders = { tree: "/work/run-1/tree", data: "/work/run-1/data", out: "/work/run-1/out" };
    await runScanner(one, folders, "gitleaks", ["dir", "--no-banner"], { timeoutMs: 20 * 60_000, switches: { GITLEAKS_NO_UPDATE: "1" } });
    await runScanner(one, folders, "trivy", ["fs", "."], { timeoutMs: 60_000, cwd: folders.out, maxBytes: 4_000_000 });
    expect(one.calls).toHaveLength(2);
    const [first, second] = one.calls;
    expect(first).toMatchObject({ command: "gitleaks", args: ["dir", "--no-banner"] });
    expect(first!.options).toMatchObject({ cwd: folders.tree, uid: 1004, gid: 1004, timeoutMs: 10 * 60_000 });
    expect(first!.options.env).toEqual(scannerEnv(one, folders, { GITLEAKS_NO_UPDATE: "1" }));
    expect(second!.options).toMatchObject({ cwd: folders.out, uid: 1004, gid: 1004, timeoutMs: 60_000, maxBytes: 4_000_000 });
  });

  it("has what it wrote read as data: a plain file of its own folder, up to a size, never through a link", async () => {
    const out = path.join(root, "out");
    mkdirSync(out);
    writeFileSync(path.join(out, "gitleaks.json"), '[{"RuleID":"aws-access-token"}]');
    writeFileSync(path.join(root, "runner-only.txt"), "the runner's own");
    symlinkSync(path.join(root, "runner-only.txt"), path.join(out, "link.json"));
    mkdirSync(path.join(out, "folder.json"));
    writeFileSync(path.join(out, "empty.json"), "");

    expect((await readOut({ out }, "gitleaks.json", 1_000))?.toString("utf8")).toBe('[{"RuleID":"aws-access-token"}]');
    expect((await readOut({ out }, "empty.json", 1_000))?.length).toBe(0);
    expect(await readOut({ out }, "gitleaks.json", 10)).toBeNull();
    expect(await readOut({ out }, "missing.json", 1_000)).toBeNull();
    expect(await readOut({ out }, "link.json", 1_000)).toBeNull();
    expect(await readOut({ out }, "folder.json", 1_000)).toBeNull();
    for (const name of ["../runner-only.txt", "tmp/x.json", "", ".", "..", "a\0b"]) {
      expect(await readOut({ out }, name, 1_000), JSON.stringify(name)).toBeNull();
    }
  });

  it("is ended with everything it started, and that never fails", async () => {
    const one = host();
    await stopScanners(one);
    expect(one.calls.map((call) => [call.command, ...call.args])).toEqual([["pkill", "-KILL", "-U", "1004"]]);

    const none = host({ scanner: { home: "/home/scanner" } });
    await stopScanners(none);
    expect(none.calls).toEqual([]);
    await expect(
      stopScanners(
        host({
          exec: async () => {
            throw new Error("spawn pkill ENOENT");
          },
        }),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("Security's two tasks in the worker", () => {
  it("each have a mode, as every kind of task does", () => {
    expect(Object.keys(MODES).sort()).toEqual([...TASK_KINDS].sort());
    expect(TASK_KINDS).toContain("scan");
    expect(TASK_KINDS).toContain("advisories");
  });
});

describe("what Security's work says to the control function", () => {
  const BASE = "https://abc.lambda-url.us-east-1.on.aws";
  const S3 = "https://autopilot-bucket.s3.us-east-1.amazonaws.com/transcripts/security/scans/0123456789ab/report.json?X-Amz-Signature=abc";

  function answering(answer: (path: string, body: unknown) => unknown) {
    const asked: { path: string; body: unknown; authorization: string }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const path = url.slice(BASE.length);
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      asked.push({ path, body, authorization: (init?.headers as Record<string, string>).authorization ?? "" });
      const said = answer(path, body);
      return said instanceof Response ? said : Response.json(said);
    };
    return { asked, fetchImpl };
  }

  it("asks where to upload one thing of one size, and takes only an address on S3 for that size", async () => {
    const good = answering(() => ({ url: S3, contentType: "application/json", bytes: 4_096 }));
    const client = taskControlClient(BASE, "task-token", { fetchImpl: good.fetchImpl });
    expect(await client.uploadFor({ what: "report", bytes: 4_096 })).toEqual({ url: S3, contentType: "application/json", bytes: 4_096 });
    expect(good.asked).toEqual([{ path: "/runs/upload", body: { what: "report", bytes: 4_096 }, authorization: "Bearer task-token" }]);

    const refusals: unknown[] = [
      { url: "https://evil.example/upload", contentType: "application/json", bytes: 4_096 },
      { url: S3, contentType: "application/json", bytes: 9_999 },
      { url: S3, bytes: 4_096 },
      { url: S3, contentType: "", bytes: 4_096 },
      { error: "not built yet" },
      Response.json({ error: "not built yet" }, { status: 501 }),
      Response.json({ error: "no bucket" }, { status: 409 }),
    ];
    for (const refusal of refusals) {
      const one = taskControlClient(BASE, "task-token", { fetchImpl: answering(() => refusal).fetchImpl, sleep: async () => undefined });
      expect(await one.uploadFor({ what: "report", bytes: 4_096 }), JSON.stringify(refusal)).toBeNull();
    }
  });

  it("says a note as the work goes, for a task and for a coding run, and gives the answer as it came", async () => {
    for (const make of [taskControlClient, controlClient]) {
      const taken = answering(() => ({ ok: true, merged: 3 }));
      const client = make(BASE, "the-token", { fetchImpl: taken.fetchImpl });
      const note = { what: "matches", repoId: 4711, matches: { bytes: 120, sha256: "a".repeat(64) } };
      expect(await client.say(note)).toEqual({ ok: true, merged: 3 });
      expect(taken.asked).toEqual([{ path: "/runs/security", body: note, authorization: "Bearer the-token" }]);

      const refused = make(BASE, "the-token", { fetchImpl: answering(() => Response.json({ error: "not built yet" }, { status: 501 })).fetchImpl, sleep: async () => undefined });
      await expect(refused.say(note)).rejects.toThrow();
    }
  });
});
