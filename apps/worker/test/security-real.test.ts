import { execFileSync } from "node:child_process";
import { ClaudeAccess } from "../src/claude-access";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readInventory, readScanReport, readScanResult } from "@autopilot/core/security";
import { RunEvents } from "../src/emit";
import { exec, type Exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { TaskContext } from "../src/modes";
import { runScan } from "../src/modes/scan";
import type { Download, Upload } from "../src/security/data-files";
import { CUT_OFF, type ScannerIdentity } from "../src/security/scanner";
import { OPENGREP_RULES, SCANNER_PINS } from "../src/security/scanners";
import { makeWorkDir } from "../src/workdir";
import { writeData } from "./security-fixtures";

/**
 * The real scanners, inside the worker's image: the one place they run before production. CI
 * builds the image and runs this file in it as root, with no network (docker run --network
 * none; see .github/actions/build-and-test). It scans a small repository it writes itself, with
 * the real scan code and the real scanners as the scanners' user, against a fixture of the
 * vulnerability data, and checks that each scanner found what it should, with the fields the
 * engine needs, and that the made-up secret's value is nowhere in what is handed in.
 *
 * Where the image's scanners' user is not set (AUTOPILOT_SCANNER_UID, which the image sets), as
 * on a laptop, it is skipped. Inside the image a scanner that is missing fails it.
 */

const SCANNER_UID = process.env.AUTOPILOT_SCANNER_UID;
const inImage = SCANNER_UID !== undefined && SCANNER_UID !== "";
const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** The image's launcher that cuts the scanners off from the network (apps/worker/no-network.c). */
const NO_NETWORK = process.env.AUTOPILOT_SCANNER_NO_NETWORK ?? "";

/** Every program the scan started as the scanners' user, by what it started: proof each went through the launcher. */
function noting(started: string[], uid: number): Exec {
  return async (command, args, options) => {
    if (options.uid === uid) started.push([command, ...args.slice(0, 1)].join(" "));
    return await exec(command, args, options);
  };
}

/** A GitHub token's shape that Gitleaks knows, made of random letters at run time: never a real one. */
const madeUpSecret = (): string => {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return ["gh", "p_", ...[...randomBytes(36)].map((byte) => letters[byte % letters.length])].join("");
};

const TREE = (secret: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { lodash: "4.17.20" } }, null, 2),
  "package-lock.json": JSON.stringify(
    {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { lodash: "4.17.20" } },
        "node_modules/lodash": { version: "4.17.20", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz", license: "MIT" },
      },
    },
    null,
    2,
  ),
  // A Go module beside the npm one. Trivy lists the module itself among its packages, with no
  // version: that is not a package to match, and must not make the list read as failed.
  "go.mod": "module example.com/fixture\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.9.0\n",
  "config/deploy.sh": `#!/bin/sh\nexport GITHUB_TOKEN=${secret}\n`,
  // Runs as root, from a base that is not pinned: Trivy's Dockerfile checks flag both.
  Dockerfile: "FROM node:latest\nCOPY . /app\nCMD [\"node\", \"/app/index.js\"]\n",
  ".github/workflows/ci.yml": [
    "name: ci",
    "on: [push]",
    "permissions: {}",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: some-org/some-action@v1",
    "      - run: echo \"${{ github.event.head_commit.message }}\"",
  ].join("\n"),
  "app/run.py": "import subprocess\n\n\ndef go(cmd):\n    subprocess.call(cmd, shell=True)\n",
});

describe.skipIf(!inImage)("the real scanners, inside the worker image (skipped where the image's scanners are not installed)", () => {
  let root: string;
  let result: Awaited<ReturnType<typeof scanOnce>>;
  const works: string[] = [];

  async function scanOnce() {
    const secret = madeUpSecret();
    // A repository of one commit, as the scan fetches one from GitHub.
    const source = path.join(root, "source");
    for (const [name, text] of Object.entries(TREE(secret))) {
      mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
      writeFileSync(path.join(source, name), text);
    }
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd: source, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    const commit = git("rev-parse", "HEAD");

    // The data, in the shape the gathering hands in: a manifest and its pieces, lodash vulnerable in it.
    const published = path.join(root, "published");
    mkdirSync(published);
    const { manifest, pieces } = writeData(published);
    const download: Download = async (url) => {
      const bytes = pieces[url.replace("https://bucket.s3.amazonaws.com/", "")];
      return bytes ? new Response(new Uint8Array(bytes)) : new Response("missing", { status: 404 });
    };

    const uploads: Buffer[] = [];
    const results: unknown[] = [];
    const logged: string[] = [];
    const started: string[] = [];
    // With the image's launcher, as main.ts gives it.
    const scanner: ScannerIdentity = {
      uid: Number(SCANNER_UID),
      gid: Number(process.env.AUTOPILOT_SCANNER_GID ?? SCANNER_UID),
      home: process.env.AUTOPILOT_SCANNER_HOME ?? "/home/scanner",
      noNetwork: NO_NETWORK,
    };
    const log = new RunLog(Date.now, (line) => logged.push(line));
    // The work folder exactly as main.ts makes every task's (under /work in the image, closed to
    // everybody but the runner), and left as it is made: the scan's own code must open what the
    // scanners' user needs, as it must in production.
    const work = await makeWorkDir(process.env);
    works.push(work);
    const ctx: TaskContext = {
      control: {
        input: async () => ({
          kind: "scan",
          repo: "acme/fixture",
          repoId: 1,
          commit,
          cloneUrl: source,
          github: { token: "made-up-token-for-the-self-test", expiresAt: "" },
          sources: ["osv", "gitleaks", "trivy", "opengrep", "zizmor"],
          data: { manifest, urls: Object.fromEntries(manifest.pieces.map((one) => [one.name, `https://bucket.s3.amazonaws.com/${one.name}`])) },
          salt: "ab12cd34ef56ab12",
        }),
        result: async (said) => void results.push(structuredClone(said)),
        uploadUrl: async () => null,
        uploadFor: async (what) => ({ url: `https://bucket.s3.amazonaws.com/${what.what}`, contentType: "application/json", bytes: what.bytes }),
        say: async () => ({}),
      },
      exec: noting(started, Number(SCANNER_UID)),
      log,
      events: new RunEvents("0123456789ab", log, () => undefined),
      workDir: work,
      runId: "0123456789ab",
      home: "/root",
      path: IMAGE_PATH,
      agent: { home: "/home/agent" },
      reviewer: { home: "/home/reviewer" },
      scanner,
      claudeCommand: ["false"],
      codexCommand: ["false"],
      claude: ClaudeAccess.direct("unused"),
      mcpTokens: {},
      deadlineAt: Date.now() + 25 * 60_000,
      now: () => Date.now(),
      stopRequested: () => false,
    };
    const upload: Upload = async (_url, _headers, body) => {
      uploads.push(Buffer.isBuffer(body) ? body : readFileSync(body.file));
      return { ok: true, status: 200 };
    };
    const code = await runScan(ctx, { allowLocalRemote: true, download, upload });
    return { code, secret, uploads, results, logged, started, facts: await opengrepFacts(ctx.scanner!) };
  }

  /**
   * What Opengrep says of itself as the scanners' user, with its environment: its version, its
   * options, and a scan of the one Python file without --quiet. Printed when a scanner fails,
   * so one CI round tells as much as it can. The file has no secret in it.
   */
  async function opengrepFacts(scanner: { uid?: number; gid?: number; home: string }): Promise<string> {
    const place = path.join(root, "facts");
    mkdirSync(path.join(place, "tree"), { recursive: true, mode: 0o755 });
    mkdirSync(path.join(place, "out", "tmp"), { recursive: true });
    writeFileSync(path.join(place, "tree", "run.py"), TREE("")["app/run.py"]!);
    chmodSync(place, 0o755);
    execFileSync("chown", ["-R", `${scanner.uid}:${scanner.gid}`, path.join(place, "out")]);
    const env = { PATH: IMAGE_PATH, HOME: scanner.home, LANG: "C.UTF-8", TMPDIR: path.join(place, "out", "tmp"), NO_COLOR: "1" };
    const said: string[] = [];
    const run = async (label: string, args: string[]) => {
      const ran = await exec("opengrep", args, { cwd: path.join(place, "tree"), env, uid: scanner.uid, gid: scanner.gid, timeoutMs: 5 * 60_000 });
      const cut = (text: string) => (text.length > 6_000 ? `…${text.slice(-6_000)}` : text);
      said.push(`--- ${label}: exit ${ran.code ?? ran.signal}${ran.timedOut ? " (out of time)" : ""}\n[stdout]\n${cut(ran.stdout)}\n[stderr]\n${cut(ran.stderr)}`);
    };
    await run("opengrep --version", ["--version"]);
    await run("opengrep scan --help", ["scan", "--help"]);
    await run("the scan, without --quiet", [
      "scan", "--config", OPENGREP_RULES, "--json", "--json-output", path.join(place, "out", "o.json"),
      "--timeout", "30", "--max-target-bytes", "2000000", ".",
    ]);
    try {
      said.push(`--- its JSON report, start:\n${readFileSync(path.join(place, "out", "o.json"), "utf8").slice(0, 6_000)}`);
    } catch (error) {
      said.push(`--- no JSON report: ${String(error)}`);
    }
    return said.join("\n");
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-real-scanners-")));
    // Only for the facts about Opengrep below, which run it in a folder of the test's own: the
    // scan itself works in a task's work folder, which the test does not touch.
    chmodSync(root, 0o755);
    result = await scanOnce();
  }, 25 * 60_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    for (const work of works) rmSync(work, { recursive: true, force: true });
  });

  it("has every scanner, and Opengrep's rules, where the runner starts them", async () => {
    // And a task's work folder is made closed, as the scan above was given it.
    const fresh = await makeWorkDir(process.env);
    works.push(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    for (const pin of SCANNER_PINS) expect(existsSync(`/usr/local/bin/${pin.command}`), `${pin.command} is missing from the image`).toBe(true);
    expect(existsSync(OPENGREP_RULES), "Opengrep's rules are missing from the image").toBe(true);
  });

  it("ran every scanner through the launcher, cut off from the network", () => {
    const said = result.logged.filter((line) => /cut off from the network/.test(line));
    // Where this fails with "could not be cut off", the line says why: the machine refused the filter, or the image has no launcher.
    expect(said.map((line) => line.replace(/^.*?(The scanners)/, "$1")), result.logged.join("\n")).toEqual([CUT_OFF]);
    const direct = result.started.filter((one) => !one.startsWith(`${NO_NETWORK} `));
    expect(direct, `started as the scanners' user without the launcher:\n${direct.join("\n")}`).toEqual([]);
    for (const pin of SCANNER_PINS) expect(result.started, `${pin.command} was not started through the launcher`).toContain(`${NO_NETWORK} ${pin.command}`);
  });

  it("scans, uploads a report and an inventory the control function reads, and hands in the result", () => {
    expect(result.code, result.logged.join("\n")).toBe(0);
    expect(result.uploads).toHaveLength(2);
    const scanResult = readScanResult(result.results[0]);
    expect(scanResult?.status).toBe("done");
    const read = readInventory(JSON.parse(result.uploads[0]!.toString()));
    if (typeof read === "string") throw new Error(read);
    // The go.mod's requirement is listed, and its own module is not.
    const go = read.inventory.packages.filter((one) => one.ecosystem === "Go").map((one) => `${one.name} ${one.version} ${one.path}`);
    console.log(`The Go packages listed:\n${go.join("\n") || "-"}`);
    expect.soft(go).toEqual(["github.com/gin-gonic/gin v1.9.0 go.mod"]);
  });

  it("each scanner ended well and found what it should, with the fields the engine needs", () => {
    const read = readScanReport(JSON.parse(result.uploads[1]!.toString()));
    if (typeof read === "string") throw new Error(read);
    const { report, refused } = read;
    expect(refused).toEqual([]);
    // Every scanner's ending, printed whole, and one failure naming all that did not end well.
    const endings = report.scanners.map((one) => `${one.ok ? "ok    " : "FAILED"} ${one.key} ${one.version} (${one.seconds} s): ${one.note || "-"}`);
    console.log(`How each scanner ended:\n${endings.join("\n")}`);
    const failed = report.scanners.filter((one) => !one.ok);
    if (failed.length > 0) {
      console.log(`What the run logged:\n${result.logged.join("\n")}`);
      console.log(`Facts about Opengrep, as the scanners' user:\n${result.facts}`);
    }
    expect.soft(failed.map((one) => `${one.key}: ${one.note}`)).toEqual([]);
    expect(report.scanners.map((one) => one.key).sort()).toEqual(["gitleaks", "opengrep", "osv", "trivy", "zizmor"]);
    const by = (key: string) => report.findings.filter((one) => one.source.key === key);
    // What each found, by rule and place: findings hold no secret's value, and the line of none.
    console.log(`What each scanner found:\n${report.findings.map((one) => `${one.source.key} ${one.kind} ${one.rule?.id ?? one.vulnerability?.id ?? "-"} ${one.place.path}:${one.place.line ?? ""}`).join("\n")}`);
    // Each check below is soft: one round of CI reports every scanner that falls short, not the first.

    // The dependency, matched against the fixture data.
    expect.soft(by("osv")).toEqual([
      expect.objectContaining({
        kind: "dependency",
        place: expect.objectContaining({ path: "package-lock.json" }),
        vulnerability: expect.objectContaining({ id: "CVE-2021-23337", package: { ecosystem: "npm", name: "lodash" }, versions: ["4.17.20"], fixedIn: "4.17.21" }),
      }),
    ]);
    // The made-up secret, by its rule and place, with a hash and nothing of its line.
    const secrets = by("gitleaks");
    expect.soft(secrets.length).toBeGreaterThan(0);
    for (const one of secrets) {
      expect.soft(one).toMatchObject({ kind: "secret", detail: "", place: { path: "config/deploy.sh", line: 2, note: null, lines: null } });
      expect.soft(one.anchor).toMatch(/^[0-9a-f]{32}$/);
    }
    // The Dockerfile's setup.
    const image = by("trivy");
    expect.soft(image.length).toBeGreaterThan(0);
    expect.soft(image.every((one) => one.kind === "image" && one.place.path === "Dockerfile" && one.rule !== null)).toBe(true);
    expect.soft(image.some((one) => /DS-?0*02\b/i.test(`${one.rule?.id} ${one.source.ref}`)), JSON.stringify(image.map((one) => one.rule?.id))).toBe(true);
    // The action not pinned to a commit.
    const workflow = by("zizmor");
    expect.soft(workflow.some((one) => one.kind === "workflow" && one.place.path === ".github/workflows/ci.yml" && /unpinned-uses/.test(one.rule?.id ?? "")), JSON.stringify(workflow.map((one) => one.rule?.id))).toBe(true);
    // The code.
    const code = by("opengrep");
    expect.soft(code.some((one) => one.kind === "code" && one.place.path === "app/run.py" && /^python\.lang\.security\.audit\.subprocess-shell-true$/.test(one.rule?.id ?? "") && (one.place.lines?.length ?? 0) > 0), JSON.stringify(code.map((one) => one.rule?.id))).toBe(true);
  });

  it("the made-up secret's value is nowhere in what was handed in, uploaded or logged", () => {
    expect(result.secret).toMatch(/^ghp_[A-Za-z0-9]{36}$/);
    for (const said of [...result.uploads.map((one) => one.toString()), JSON.stringify(result.results), result.logged.join("\n")]) {
      expect(said.includes(result.secret)).toBe(false);
    }
  });
});

/**
 * The launcher itself, inside the image, as the scanners' user: what a scanner taken over by a
 * file it reads could try. Python, from the image, stands in for such a scanner. Each check says
 * what was refused or allowed, so one CI round shows the whole picture.
 */
describe.skipIf(!inImage)("the launcher that cuts the scanners off from the network, inside the worker image", () => {
  const as = { uid: Number(SCANNER_UID), gid: Number(process.env.AUTOPILOT_SCANNER_GID ?? SCANNER_UID) };
  const env = { PATH: IMAGE_PATH, HOME: process.env.AUTOPILOT_SCANNER_HOME ?? "/home/scanner", LANG: "C.UTF-8" };
  /** Runs Python's code as the scanners' user, through the launcher or not: what it printed, and how it ended. */
  const python = async (code: string, through: boolean) => {
    const args = ["-I", "-c", code];
    const ran = await exec(through ? NO_NETWORK : "python3", through ? ["python3", ...args] : args, { cwd: "/", env, ...as, timeoutMs: 30_000 });
    return `${ran.stdout.trim()}${ran.stderr.trim() ? ` [stderr: ${ran.stderr.trim().slice(-400)}]` : ""} (exit ${ran.code ?? ran.signal})`;
  };
  /** Opens a socket of a family, connects where asked, and says what happened: "open", "connected", or "refused <errno>". */
  const trySocket = (family: string, kind: string, connect: string | null) =>
    [
      "import socket",
      "try:",
      `    s = socket.socket(socket.${family}, socket.${kind})`,
      "    print('open')",
      ...(connect ? ["    s.settimeout(5)", `    s.connect(${connect})`, "    print('connected')"] : []),
      "except OSError as e:",
      "    print('refused', e.errno)",
    ].join("\n");

  it("is in the image, where the image says, and this machine takes its filter", async () => {
    expect(NO_NETWORK, "AUTOPILOT_SCANNER_NO_NETWORK is not set in the image").toBe("/opt/autopilot/bin/no-network");
    expect(existsSync(NO_NETWORK), `${NO_NETWORK} is missing from the image`).toBe(true);
    const check = await exec(NO_NETWORK, ["--check"], { env, ...as, timeoutMs: 30_000 });
    expect(check.code, `--check as the scanners' user did not answer 0: ${check.stderr}`).toBe(0);
    const nothing = await exec(NO_NETWORK, [], { env, ...as, timeoutMs: 30_000 });
    expect(nothing.code).toBe(64);
    const missing = await exec(NO_NETWORK, ["no-such-program-anywhere"], { env, ...as, timeoutMs: 30_000 });
    expect(missing.code, missing.stderr).toBe(127);
  });

  it("refuses an internet socket that works without it: IPv4, to a listener on this machine, and IPv6", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const v4 = trySocket("AF_INET", "SOCK_STREAM", `("127.0.0.1", ${port})`);
      expect(await python(v4, false), "without the launcher, the scanners' user should reach a listener on 127.0.0.1").toBe("open\nconnected (exit 0)");
      expect(await python(v4, true), "through the launcher, an IPv4 socket should be refused (13: EACCES)").toBe("refused 13 (exit 0)");
      // Only opened: a container may have no IPv6 address to connect to, and the socket is what is refused.
      expect(await python(trySocket("AF_INET6", "SOCK_STREAM", null), true), "through the launcher, an IPv6 socket should be refused").toBe("refused 13 (exit 0)");
      expect(await python(trySocket("AF_INET", "SOCK_DGRAM", null), true), "through the launcher, a UDP socket (a DNS question) should be refused").toBe("refused 13 (exit 0)");
      expect(await python(trySocket("AF_NETLINK", "SOCK_RAW", null), true), "through the launcher, a netlink socket should be refused").toBe("refused 13 (exit 0)");
    } finally {
      server.close();
    }
  });

  it("still opens a Unix socket, and refuses io_uring, which can open a socket without asking for one", async () => {
    expect(await python(trySocket("AF_UNIX", "SOCK_STREAM", null), true), "through the launcher, a Unix socket should still open").toBe("open (exit 0)");
    // io_uring_setup (425 on x86_64), asked directly: refused, so nothing can be opened through it.
    const uring = [
      "import ctypes",
      "libc = ctypes.CDLL(None, use_errno=True)",
      "params = ctypes.create_string_buffer(120)",
      "got = libc.syscall(425, 8, params)",
      "print('refused' if got == -1 else 'opened', ctypes.get_errno())",
    ].join("\n");
    expect(await python(uring, true), "through the launcher, io_uring_setup should be refused").toMatch(/^refused \d+ \(exit 0\)$/);
  });

  it("keeps the filter on everything the program starts", async () => {
    const child = `import subprocess, sys; print(subprocess.run([sys.executable, '-I', '-c', ${JSON.stringify(trySocket("AF_INET", "SOCK_STREAM", null))}], capture_output=True, text=True).stdout.strip())`;
    expect(await python(child, true), "a program started by the launched one should be refused a socket too").toBe("refused 13 (exit 0)");
  });
});
