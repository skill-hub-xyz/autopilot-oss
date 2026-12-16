import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { suiteCommand, type TestSuite } from "@autopilot/core";
import { QUIET_MS } from "./claude";
import type { Exec } from "./exec";
import { PLAIN_PATH } from "./postgres";
import { oneLine } from "./steps/kit";

/**
 * A page of facts about the run's container, made by the worker afresh for each run and handed
 * to Claude Code at the top of its instructions (prompt.ts): which tools are here and which are
 * not, the test database that is already running, how the repository is built and tested, and
 * what will not work. Claude Code writes none of it and nothing of it is kept: each run checks
 * the container it is in, in a second or two, so the page cannot go stale.
 *
 * Why: in twenty-six real runs about a quarter of the backend's working time went on finding
 * out what the container has. Twelve of fourteen runs hunted for tools, and six built a database
 * of their own while one was already up.
 */

/** One tool a run may look for: its name in the page, the program that says it is here, and how to ask its version. */
export interface ToolProbe {
  label: string;
  program: string;
  /** A shell command printing the version on its first line. Unset: presence is all. */
  version?: string;
}

/**
 * The tools looked for. Common ones on purpose, present or not: what is missing is said too, so
 * nobody looks for it. Each is checked by running it, never taken from a list.
 */
export const TOOL_PROBES: readonly ToolProbe[] = [
  { label: "Node.js", program: "node", version: "node --version" },
  { label: "npm", program: "npm", version: "npm --version" },
  { label: "pnpm", program: "pnpm", version: "pnpm --version" },
  { label: "yarn", program: "yarn", version: "yarn --version" },
  { label: "bun", program: "bun", version: "bun --version" },
  { label: "Go", program: "go", version: "GOTOOLCHAIN=local go version" },
  { label: "Python", program: "python3", version: "python3 --version" },
  { label: "pip", program: "python3", version: "python3 -m pip --version" },
  { label: "venv", program: "python3", version: "python3 -c 'import venv, ensurepip' && echo present" },
  { label: "psql", program: "psql", version: "psql --version" },
  { label: "git", program: "git", version: "git --version" },
  { label: "ripgrep (rg)", program: "rg", version: "rg --version" },
  { label: "gcc", program: "gcc", version: "gcc --version" },
  { label: "make", program: "make", version: "make --version" },
  { label: "curl", program: "curl", version: "curl --version" },
  { label: "wget", program: "wget", version: "wget --version" },
  { label: "jq", program: "jq", version: "jq --version" },
  { label: "autopilot-browser (headless Chromium)", program: "autopilot-browser" },
  { label: "Docker", program: "docker" },
  { label: "Java", program: "java", version: "java -version" },
  { label: "Ruby", program: "ruby", version: "ruby --version" },
  { label: "Rust (cargo)", program: "cargo", version: "cargo --version" },
  { label: "sudo", program: "sudo" },
];

export interface ToolFound {
  label: string;
  /** Unset when it is not here. Empty when it is here and said no version. */
  version?: string;
}

/** The longest the probe may take. Most take a few hundred milliseconds in all. */
const PROBE_MS = 20_000;

/**
 * Runs every probe in one shell, as the agent, with the agent's own PATH: what the agent will
 * find is what is found. A probe that fails or prints nothing is missing; one that hangs ends
 * with the shell, and so does every probe after it, which then count as missing.
 */
export async function probeTools(
  exec: Exec,
  as: { env: Record<string, string>; uid?: number; gid?: number },
  probes: readonly ToolProbe[] = TOOL_PROBES,
): Promise<{ tools: ToolFound[]; cpus?: number; memoryGb?: number }> {
  const lines = probes.map((probe, i) => {
    const run = probe.version ?? "echo present";
    // pipefail: the status is the tool's. 141 is head closing the pipe early, after its line.
    return `if command -v ${quote(probe.program)} >/dev/null 2>&1; then v=$(set -o pipefail; { ${run}; } 2>&1 </dev/null | head -n 1); s=$?; printf 'T%s\\t%s\\t%s\\n' ${i} "$s" "$v"; fi`;
  });
  const script = [
    ...lines,
    "printf 'C\\t%s\\n' \"$(nproc 2>/dev/null)\"",
    // A container's memory is its cgroup's limit, in bytes (M), when it has one; else the
    // machine's, in kB as /proc/meminfo has it (K). No arithmetic in the shell: the image's awk
    // prints a number this large as 1.6e+10, which is not read as a number below.
    "m=$(cat /sys/fs/cgroup/memory.max 2>/dev/null); case $m in ''|max) printf 'K\\t%s\\n' \"$(sed -n 's/^MemTotal:[[:space:]]*\\([0-9][0-9]*\\) kB.*/\\1/p' /proc/meminfo 2>/dev/null)\" ;; *) printf 'M\\t%s\\n' \"$m\" ;; esac",
  ].join("\n");
  const result = await exec("bash", ["-c", script], {
    cwd: "/",
    env: as.env,
    uid: as.uid,
    gid: as.gid,
    timeoutMs: PROBE_MS,
    maxBytes: 64_000,
  });
  const found = new Map<number, string>();
  let cpus: number | undefined;
  let memoryGb: number | undefined;
  for (const line of result.stdout.split("\n")) {
    const tool = /^T(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (tool) {
      const status = Number(tool[2]);
      const version = status === 0 || status === 141 ? cleanVersion(tool[3]!) : null;
      if (version !== null) found.set(Number(tool[1]), version);
      continue;
    }
    const c = /^C\t(\d+)$/.exec(line);
    if (c) cpus = Number(c[1]) || undefined;
    const m = /^([MK])\t(\d+)$/.exec(line);
    if (m) memoryGb = Math.round((Number(m[2]) * (m[1] === "K" ? 1024 : 1)) / 1024 ** 3) || undefined;
  }
  const tools = probes.map((probe, i) => {
    const version = found.get(i);
    return version === undefined ? { label: probe.label } : { label: probe.label, version };
  });
  return { tools, ...(cpus ? { cpus } : {}), ...(memoryGb ? { memoryGb } : {}) };
}

/** The version in a tool's first line ("go version go1.26.11 linux/amd64" gives "1.26.11"); "" for none; null when it failed. */
export function cleanVersion(line: string): string | null {
  const text = oneLine(line, 200);
  if (text === "") return null;
  if (/not found|no such file|no module|error|cannot|unknown option/i.test(text)) return null;
  if (text === "present") return "";
  const number = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
  return number ? number[1]! : "";
}

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The run's test database, as the page says it. */
export interface DatabaseFacts {
  /** Such as "16.4". */
  version: string;
  /** host:port, such as 127.0.0.1:5432. */
  at: string;
  /** The migrations applied to it, a folder of the repository. */
  migrations: string;
  /** The database's psql. */
  psql: string;
  /** Go's packages each get a copy of it (GOFLAGS). */
  perPackage: boolean;
  /** The program that gives a fresh copy, when it could be written. */
  scratch?: string;
}

export interface FactsInput {
  tools: readonly ToolFound[];
  cpus?: number;
  memoryGb?: number;
  /** The repository's whole suite, from Autopilot's registry. Null: Autopilot has none for it. */
  suite: TestSuite | null;
  /** The suite needs a database and Autopilot could not start it. */
  databaseFailed?: boolean;
  database?: DatabaseFacts;
  /** The names at the root of the repository, from the runner's own clone. */
  rootNames: readonly string[];
  /** The run has a browser for the web app's pages; "mobile": the repository is an app the browser cannot show. */
  browser?: "web" | "mobile";
}

/** Files at a repository's root that say how it is built and tested, and what each means. */
const BUILD_FILES: readonly [string, string][] = [
  ["package.json", "package.json (its scripts)"],
  ["package-lock.json", "package-lock.json (npm ci)"],
  ["pnpm-lock.yaml", "pnpm-lock.yaml (pnpm install --frozen-lockfile)"],
  ["yarn.lock", "yarn.lock (yarn install --frozen-lockfile)"],
  ["go.work", "go.work (a Go workspace)"],
  ["go.mod", "go.mod"],
  ["Makefile", "Makefile"],
  ["pyproject.toml", "pyproject.toml"],
  ["requirements.txt", "requirements.txt"],
  ["Cargo.toml", "Cargo.toml"],
  ["docker-compose.yml", "docker-compose.yml (Docker will not run here)"],
  ["CLAUDE.md", "CLAUDE.md (read it first)"],
];

/** The page itself: short, one screen, plain lines. */
export function factsPage(input: FactsInput): string {
  const here = input.tools.filter((tool) => tool.version !== undefined);
  const missing = input.tools.filter((tool) => tool.version === undefined).map((tool) => tool.label);
  const named = here.map((tool) => (tool.version ? `${tool.label} ${tool.version}` : tool.label));
  const machine = [input.cpus ? `${input.cpus} CPUs` : "", input.memoryGb ? `${input.memoryGb} GB of memory` : ""].filter(Boolean).join(", ");
  const has = (label: string) => here.some((tool) => tool.label === label);
  const lines: string[] = [];
  lines.push(`- Installed: ${named.length > 0 ? named.join(", ") : "nothing Autopilot looks for answered"}.`);
  if (missing.length > 0) lines.push(`- Not installed, so do not look for them: ${missing.join(", ")}.`);
  lines.push(
    `- You run as an ordinary user, not root${machine ? `, with ${machine}` : ""}. ${has("sudo") ? "Install" : "Nothing can be installed system-wide (no sudo): install"} a project's own packages into the repository or your home folder, as its lockfile says${has("Python") ? "; for Python, a venv (python3 -m venv)" : ""}.`,
  );

  // The test database.
  const { database, suite } = input;
  if (database) {
    const copy = database.perPackage ? " Each Go package's tests already get a copy of it of their own (GOFLAGS), as Autopilot's own runs do." : "";
    const scratch = database.scratch
      ? ` For a fresh scratch database, run \`${database.scratch}\`: it prints the address of a new copy of yours (close your own connections to it first). It reaches only this container's test server.`
      : "";
    lines.push(
      `- A test database is already running: Postgres ${database.version} on ${database.at}, started by Autopilot for this run. TEST_DATABASE_URL in your environment names your own database on it, with the migrations of ${database.migrations} applied; its psql is ${database.psql}.${copy}${scratch} Do not start, install or build another Postgres.`,
    );
  } else if (input.databaseFailed) {
    lines.push("- The tests' database could not be started for this run, so the tests that need it skip. Do not try to build one: say so in checks.");
  } else {
    lines.push("- No database is running for this run: this repository's tests need none, as far as Autopilot knows.");
  }

  // How the repository is built and tested.
  if (suite) {
    const install = suite.runner === "jest" ? ` Its dependencies install with \`${suite.install}\`.` : "";
    lines.push(
      `- This repository's whole test suite, as Autopilot runs it: \`${suiteCommand(suite)}\`.${install} After you finish, Autopilot runs the whole suite itself and tells old failures from new ones, so run only the tests that apply to your change.`,
    );
  } else {
    lines.push("- Autopilot has no entry for how this repository is built and tested: read its README, CLAUDE.md and CI workflows for the commands.");
  }
  const files = BUILD_FILES.filter(([name]) => input.rootNames.includes(name)).map(([, said]) => said);
  if (input.rootNames.includes(".github")) files.push(".github (its CI workflows say what runs on a pull request)");
  if (files.length > 0) lines.push(`- At its root: ${files.join(", ")}.`);

  // What will not work.
  const not = [
    has("Docker") ? "" : "no Docker (no containers, no docker compose)",
    input.browser === "mobile" ? "no phone simulator or emulator: the mobile app cannot be run or seen here" : "no phone simulator or emulator",
    "no sign-in to any service, and no credential for GitHub, AWS or the product",
    "Claude Code's WebFetch and WebSearch are off (commands may still download packages from the public registries)",
    "nothing is kept for the next run: what you install or build here goes with the container",
  ].filter(Boolean);
  lines.push(`- Not available here: ${not.join("; ")}.`);
  lines.push(
    `- A command runs for up to ${minutesOf(600_000)} minutes, or ${minutesOf(1_200_000)} with a longer timeout of its own; Claude Code that prints nothing for ${minutesOf(QUIET_MS)} minutes is stopped as stuck. Start a server or a watcher in the background.`,
  );

  return `This container

Autopilot checked this container as the run started. Take it as true and do not spend time finding it out again:

${lines.join("\n")}`;
}

const minutesOf = (ms: number) => Math.round(ms / 60_000);

/**
 * The program that gives the agent a fresh scratch database: a copy of the one TEST_DATABASE_URL
 * names, made as the tests' own role, on 127.0.0.1 only. It refuses any other address, so it
 * cannot be turned on anything but the run's own throwaway server (postgres.ts), and it uses no
 * password of its own: only what the agent's environment already holds.
 */
export const SCRATCH_DATABASE_FILE = "autopilot-scratch-db";

export function scratchProgram(psql: string): string {
  return [
    "#!/bin/bash",
    "# Autopilot: a fresh copy of this run's test database, for a scratch test. Prints its address.",
    "set -u",
    `psql='${psql.replace(/'/g, `'\\''`)}'`,
    'url=${TEST_DATABASE_URL:-}',
    'if [ -z "$url" ]; then echo "No test database in this run: TEST_DATABASE_URL is not set." >&2; exit 2; fi',
    // Only the test server on this container's own 127.0.0.1, and a database name as Autopilot makes them.
    "if ! [[ $url =~ ^postgres://[^@/]+@127\\.0\\.0\\.1:[0-9]+/[a-z0-9_]+(\\?[^/@]*)?$ ]]; then echo \"TEST_DATABASE_URL does not name this container's own test database.\" >&2; exit 2; fi",
    'query=""',
    'case $url in *\\?*) query="?${url#*\\?}" ;; esac',
    "base=${url%%\\?*}",
    "server=${base%/*}",
    "template=${base##*/}",
    'name="scratch_$(date +%s)_$$"',
    '"$psql" -X -q -v ON_ERROR_STOP=1 --no-password -d "$server/postgres$query" -c "CREATE DATABASE \\"$name\\" TEMPLATE \\"$template\\"" >&2 || { echo "The copy failed: close every connection to $template first." >&2; exit 1; }',
    'echo "$server/$name$query"',
    "",
  ].join("\n");
}

/**
 * Writes the scratch program into a folder of the runner's, where the agent may run it but not
 * change it. Returns its path, or undefined when it cannot be written.
 */
export async function writeScratchProgram(folder: string, psql: string): Promise<string | undefined> {
  const program = path.join(folder, SCRATCH_DATABASE_FILE);
  if (!PLAIN_PATH.test(program)) return undefined;
  try {
    await writeFile(program, scratchProgram(psql), { flag: "wx", mode: 0o755 });
    await chmod(program, 0o755);
    return program;
  } catch {
    return undefined;
  }
}
