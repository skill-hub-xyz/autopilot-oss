import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { suiteOf, type TestSuite } from "@autopilot/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exec, type Exec } from "../src/exec";
import { TOOL_PROBES, cleanVersion, factsPage, probeTools, type FactsInput } from "../src/facts";

/**
 * The page of facts about the container that a run's Claude Code reads first (facts.ts): checked
 * by running each tool as the agent, never from a list; and short.
 */

const AGENT_UID = Number(process.env.AUTOPILOT_TEST_AGENT_UID) || undefined;
const IN_IMAGE = process.getuid?.() === 0 && AGENT_UID !== undefined;

let bin: string;
beforeEach(() => {
  bin = mkdtempSync(path.join(tmpdir(), "autopilot-facts-"));
});
afterEach(() => rmSync(bin, { recursive: true, force: true }));

function tool(name: string, script: string): void {
  writeFileSync(path.join(bin, name), `#!/bin/bash\n${script}\n`);
  chmodSync(path.join(bin, name), 0o755);
}

describe("what the container has", () => {
  it("runs each tool to find it and its version, and counts one that fails or is not there as missing", async () => {
    tool("goodtool", 'echo "goodtool version 4.5.6 (built today)"; echo "second line"');
    tool("quiettool", "exit 0");
    tool("brokentool", 'echo "goodtool 1.2.3"; exit 3');
    tool("chatty", "for i in $(seq 1 20000); do echo \"chatty 7.8 line $i\"; done");
    const probed = await probeTools(
      exec,
      { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin } },
      [
        { label: "Good", program: "goodtool", version: "goodtool --version" },
        { label: "Quiet", program: "quiettool", version: "quiettool" },
        { label: "Present", program: "quiettool" },
        { label: "Broken", program: "brokentool", version: "brokentool --version" },
        { label: "Chatty", program: "chatty", version: "chatty" },
        { label: "Absent", program: "no-such-tool-anywhere", version: "no-such-tool-anywhere --version" },
        { label: "Odd 'name'", program: "it's; rm -rf /" },
      ],
    );
    expect(probed.tools).toEqual([
      { label: "Good", version: "4.5.6" },
      // Ran, said nothing: here, no version.
      { label: "Quiet" },
      { label: "Present", version: "" },
      { label: "Broken" },
      { label: "Chatty", version: "7.8" },
      { label: "Absent" },
      { label: "Odd 'name'" },
    ]);
  });

  it("reads a version from each tool's own way of saying it", () => {
    expect(cleanVersion("v22.12.0")).toBe("22.12.0");
    expect(cleanVersion("go version go1.26.11 linux/amd64")).toBe("1.26.11");
    expect(cleanVersion("Python 3.11.2")).toBe("3.11.2");
    expect(cleanVersion("pip 23.0.1 from /usr/lib/python3/dist-packages/pip (python 3.11)")).toBe("23.0.1");
    expect(cleanVersion("psql (PostgreSQL) 16.4 (Debian 16.4-1.pgdg120+2)")).toBe("16.4");
    expect(cleanVersion("present")).toBe("");
    expect(cleanVersion("/usr/bin/python3: No module named pip")).toBeNull();
    expect(cleanVersion("")).toBeNull();
  });

  it("finds this machine's own Node, and what CPUs and memory it has", async () => {
    // Only Node and what the probe's own script runs are on the PATH. With the machine's whole
    // PATH, a machine that has every tool (CI's) runs twenty of them one after another, which
    // can take the probe's twenty seconds, and the test's, while the suite keeps every CPU busy.
    symlinkSync(process.execPath, path.join(bin, "node"));
    for (const name of ["bash", "head", "nproc", "cat", "sed"]) {
      const at = ["/usr/bin", "/bin"].map((dir) => path.join(dir, name)).find((file) => existsSync(file));
      if (at) symlinkSync(at, path.join(bin, name));
    }
    const probed = await probeTools(exec, { env: { PATH: bin, HOME: bin } });
    expect(probed.tools.map((one) => one.label)).toEqual(TOOL_PROBES.map((probe) => probe.label));
    expect(probed.tools.find((one) => one.label === "Node.js")?.version).toBe(process.versions.node);
    if (process.platform === "linux") {
      expect(probed.cpus).toBeGreaterThan(0);
      expect(probed.memoryGb).toBeGreaterThan(0);
    }
  });

  it("reads the machine's memory in kB, as /proc/meminfo has it, and a cgroup's limit in bytes", async () => {
    const says =
      (stdout: string): Exec =>
      async () => ({ code: 0, signal: null, stdout, raw: Buffer.from(stdout), stderr: "", timedOut: false, truncated: false });
    expect(await probeTools(says("C\t4\nK\t16284416\n"), { env: {} }, [])).toEqual({ tools: [], cpus: 4, memoryGb: 16 });
    expect(await probeTools(says("C\t2\nM\t8589934592\n"), { env: {} }, [])).toEqual({ tools: [], cpus: 2, memoryGb: 8 });
    // What an awk that multiplies prints for a number this large (the image's does): not a number here, so not said.
    expect(await probeTools(says("C\t2\nM\t1.67772e+10\n"), { env: {} }, [])).toEqual({ tools: [], cpus: 2 });
  });

  // The worker's image: the agent's user can run Python, with pip and venv (the Dockerfile's
  // python3). Only CI's "Test the worker inside its image" runs this.
  it.skipIf(!IN_IMAGE)("finds Python, pip and venv for the agent in the worker's image, and a venv works", { timeout: 120_000 }, async () => {
    const as = { env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/home/agent" }, uid: AGENT_UID, gid: AGENT_UID };
    const probed = await probeTools(exec, as);
    const found = (label: string) => probed.tools.find((one) => one.label === label)?.version;
    expect(found("Python")).toMatch(/^3\.11\.\d+$/);
    expect(found("pip")).toMatch(/^\d+\.\d+/);
    expect(found("venv")).toBe("");
    expect(found("Go")).toMatch(/^1\.\d+\.\d+$/);
    expect(found("psql")).toMatch(/^16\./);
    expect(found("Docker")).toBeUndefined();
    const venv = await exec("bash", ["-c", 'set -e; d=$(mktemp -d); python3 -m venv "$d/v"; "$d/v/bin/python" -c "import json; print(json.dumps({\\"ok\\": True}))"; rm -rf "$d"'], {
      cwd: "/tmp",
      ...as,
      timeoutMs: 90_000,
    });
    expect(venv.stderr).toBe("");
    expect(venv.stdout.trim()).toBe('{"ok": true}');
  });
});

describe("the page of facts", () => {
  const base: FactsInput = {
    tools: [
      { label: "Node.js", version: "22.12.0" },
      { label: "Python", version: "3.11.2" },
      { label: "autopilot-browser (headless Chromium)", version: "" },
      { label: "Docker" },
      { label: "sudo" },
    ],
    cpus: 2,
    memoryGb: 8,
    suite: null,
    rootNames: [],
  };

  it("says what is here, with versions, and what is not, so nobody looks for it", () => {
    const page = factsPage(base);
    expect(page.split("\n")[0]).toBe("This container");
    expect(page).toContain("- Installed: Node.js 22.12.0, Python 3.11.2, autopilot-browser (headless Chromium).");
    expect(page).toContain("- Not installed, so do not look for them: Docker, sudo.");
    expect(page).toContain("not root, with 2 CPUs, 8 GB of memory. Nothing can be installed system-wide (no sudo)");
    expect(page).toContain("for Python, a venv (python3 -m venv)");
    expect(page).toContain("no Docker (no containers, no docker compose)");
  });

  it("says the test database is already up, how the tests reach it, and how to get a fresh copy", () => {
    const page = factsPage({
      ...base,
      suite: suiteOf("api") as TestSuite,
      database: {
        version: "16.4",
        at: "127.0.0.1:5432",
        migrations: "db/migrations",
        psql: "/usr/lib/postgresql/16/bin/psql",
        perPackage: true,
        scratch: "/work/autopilot-scratch-db",
      },
    });
    expect(page).toContain("- A test database is already running: Postgres 16.4 on 127.0.0.1:5432, started by Autopilot for this run.");
    expect(page).toContain("TEST_DATABASE_URL in your environment names your own database on it, with the migrations of db/migrations applied");
    expect(page).toContain("Each Go package's tests already get a copy of it of their own");
    expect(page).toContain("run `/work/autopilot-scratch-db`: it prints the address of a new copy");
    expect(page).toContain("Do not start, install or build another Postgres.");
  });

  it("says when the database could not be started, and when the repository needs none", () => {
    expect(factsPage({ ...base, databaseFailed: true })).toContain("could not be started for this run");
    expect(factsPage(base)).toContain("No database is running for this run");
  });

  it("says how the repository is tested as Autopilot's registry knows it, and that Autopilot runs the whole suite after", () => {
    const suite: TestSuite = { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 };
    const page = factsPage({ ...base, suite, rootNames: ["package.json", "package-lock.json", ".github", "src", "CLAUDE.md"] });
    expect(page).toContain("whole test suite, as Autopilot runs it: `CI=true npm test`. Its dependencies install with `npm ci`.");
    expect(page).toContain("Autopilot runs the whole suite itself and tells old failures from new ones, so run only the tests that apply to your change.");
    expect(page).toContain("- At its root: package.json (its scripts), package-lock.json (npm ci), CLAUDE.md (read it first), .github (its CI workflows");
  });

  it("gives a repository Autopilot has no entry for the page with what can be known", () => {
    const page = factsPage({ ...base, rootNames: ["pyproject.toml", "Makefile"] });
    expect(page).toContain("Autopilot has no entry for how this repository is built and tested: read its README, CLAUDE.md and CI workflows");
    expect(page).toContain("- At its root: Makefile, pyproject.toml.");
  });

  it("says what will not work: the mobile app cannot be seen, no sign-in, nothing kept, the command limits", () => {
    const page = factsPage({ ...base, browser: "mobile" });
    expect(page).toContain("no phone simulator or emulator: the mobile app cannot be run or seen here");
    expect(page).toContain("no sign-in to any service");
    expect(page).toContain("WebFetch and WebSearch are off");
    expect(page).toContain("nothing is kept for the next run");
    expect(page).toContain("A command runs for up to 10 minutes, or 20 with a longer timeout of its own; Claude Code that prints nothing for 30 minutes is stopped");
  });

  it("stays one screen: a heading, a line, and a handful of lines of facts", () => {
    const page = factsPage({
      ...base,
      tools: TOOL_PROBES.map((probe, i) => (i % 2 === 0 ? { label: probe.label, version: "1.2.3" } : { label: probe.label })),
      suite: suiteOf("api"),
      database: { version: "16.4", at: "127.0.0.1:5432", migrations: "db/m", psql: "/usr/bin/psql", perPackage: true, scratch: "/work/x" },
      rootNames: ["go.work", "go.mod", "Makefile", ".github", "CLAUDE.md"],
    });
    expect(page.split("\n").length).toBeLessThanOrEqual(14);
    expect(page.length).toBeLessThan(4_000);
  });
});
