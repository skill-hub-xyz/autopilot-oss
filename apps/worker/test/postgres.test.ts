import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeScratchProgram } from "../src/facts";
import { exec, type Exec, type ExecOptions, type ExecResult } from "../src/exec";
import { RunLog } from "../src/log";
import { Postgres, postgresSetup, type PostgresSetup } from "../src/postgres";
import type { StepKit } from "../src/steps/kit";
import { OWN_DATABASE, OWN_DATABASE_EXEC, OWN_DATABASE_FILE, ownDatabaseFlags, ownDatabaseProgram } from "../src/steps/tests";

/**
 * The throwaway Postgres of a backend run (src/postgres.ts). First with its programs faked: what
 * each is given, as whom, and the files the cluster is set up with. Then a real one, where a
 * Postgres is installed: in the worker's image, or on a developer's machine.
 */

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new folder of the test's own, open for the server's user to pass through. */
function place(prefix = path.join(tmpdir(), "apg-")): string {
  const parent = mkdtempSync(prefix);
  chmodSync(parent, 0o755);
  folders.push(parent);
  return path.join(parent, "pg");
}

const ok = (stdout = ""): ExecResult => ({
  code: 0,
  signal: null,
  stdout,
  raw: Buffer.from(stdout),
  stderr: "",
  timedOut: false,
  truncated: false,
});
const failed = (stderr: string): ExecResult => ({ ...ok(), code: 1, stderr });

interface Call {
  program: string;
  args: readonly string[];
  options: ExecOptions;
}

/** Postgres's programs, faked: initdb makes the data folder and its settings, as the real one does. */
function fakePrograms(answers: { version?: string; start?: () => ExecResult; stop?: ExecResult[] } = {}) {
  const calls: Call[] = [];
  const stops = [...(answers.stop ?? [])];
  const execFake: Exec = async (command, args, options) => {
    const program = path.basename(command);
    calls.push({ program, args, options });
    if (program === "postgres") return ok(`postgres (PostgreSQL) ${answers.version ?? "16.16 (Debian 16.16-1.pgdg13+1)"}\n`);
    if (program === "initdb") {
      const data = args.find((arg) => arg.startsWith("--pgdata="))!.slice("--pgdata=".length);
      mkdirSync(data, { mode: 0o700 });
      // Its files as initdb makes them: for the server's user alone.
      writeFileSync(path.join(data, "postgresql.conf"), "# initdb's own\n", { mode: 0o600 });
      writeFileSync(path.join(data, "pg_hba.conf"), "host all all all trust\n", { mode: 0o600 });
    }
    if (program === "pg_ctl" && args[0] === "start" && answers.start) return answers.start();
    if (program === "pg_ctl" && args[0] === "stop") return stops.shift() ?? ok();
    return ok();
  };
  return { calls, exec: execFake };
}

function deps(execFake: Exec, log = new RunLog(() => 0, () => undefined)) {
  return { exec: execFake, log, path: "/usr/local/bin:/usr/bin:/bin", within: (ms: number) => ms };
}

/** As in the image: the server's own user, which a test can be only as itself. */
const SELF = { uid: process.getuid!(), gid: process.getgid!(), home: "/var/lib/postgresql" };
const SETUP: PostgresSetup = { bin: "/usr/lib/postgresql/16/bin", user: SELF, port: 5432 };

describe("the run's Postgres", () => {
  it("makes its cluster as the server's own user, closed to everyone else, on 127.0.0.1 only", async () => {
    const folder = place();
    const { calls, exec: execFake } = fakePrograms();
    const pg = await Postgres.start(deps(execFake), SETUP, folder);

    expect(pg.version).toBe("16.16");
    expect(pg.url("suite_1")).toBe("postgres://postgres:t@127.0.0.1:5432/suite_1?sslmode=disable");
    expect(pg.psql).toBe("/usr/lib/postgresql/16/bin/psql");
    expect(calls.map((call) => [call.program, call.args[0]])).toEqual([
      ["postgres", "--version"],
      ["initdb", `--pgdata=${folder}/data`],
      ["pg_ctl", "start"],
      ["psql", "-X"],
    ]);
    // Its superuser is reached through the socket only, and the tests' role over TCP with its
    // password. Text sorts as it does in production.
    expect(calls[1]!.args).toEqual([
      `--pgdata=${folder}/data`,
      "--username=autopilot",
      "--auth-local=trust",
      "--auth-host=reject",
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=icu",
      "--icu-locale=en-US",
      "--no-instructions",
      "--no-sync",
    ]);
    expect(calls[2]!.args).toEqual([
      "start",
      `--pgdata=${folder}/data`,
      `--log=${folder}/server.log`,
      "--wait",
      "--timeout=60",
      "--silent",
    ]);
    expect(calls[3]!.args).toEqual([
      "-X", "-q", "-v", "ON_ERROR_STOP=1", "--no-password",
      "-h", `${folder}/socket`, "-p", "5432", "-U", "autopilot", "-d", "postgres", "-f", "-",
    ]);
    expect(calls[3]!.options.input).toBe(
      "CREATE ROLE postgres LOGIN CREATEDB PASSWORD 't';\n\\connect template1\nCREATE EXTENSION IF NOT EXISTS \"uuid-ossp\";\n",
    );
    // Each program as the server's user, outside the cluster's folder, with nothing of the runner's.
    for (const call of calls) {
      expect(call.options).toMatchObject({ cwd: "/", uid: SELF.uid, gid: SELF.gid });
      expect(call.options.env).toEqual({ PATH: "/usr/local/bin:/usr/bin:/bin", HOME: folder, LANG: "C.UTF-8", TZ: "UTC", PGTZ: "UTC" });
    }

    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(folder, "socket")).mode & 0o777).toBe(0o700);
    expect(readFileSync(path.join(folder, "data", "pg_hba.conf"), "utf8")).toBe(
      "# Autopilot: a throwaway cluster for one run's tests.\nlocal all autopilot trust\nhost all postgres 127.0.0.1/32 scram-sha-256\n",
    );
    expect(statSync(path.join(folder, "data", "pg_hba.conf")).mode & 0o777).toBe(0o600);
    expect(readFileSync(path.join(folder, "data", "postgresql.conf"), "utf8")).toBe(
      [
        "# initdb's own",
        "",
        "# Autopilot: a throwaway cluster for one run's tests.",
        "listen_addresses = '127.0.0.1'",
        "port = 5432",
        `unix_socket_directories = '${folder}/socket'`,
        "max_connections = 200",
        "fsync = off",
        "synchronous_commit = off",
        "full_page_writes = off",
        "timezone = 'UTC'",
        "log_timezone = 'UTC'",
        "",
      ].join("\n"),
    );
  });

  it("sorts as C on a Postgres before 15, which has no other choice without a system locale", async () => {
    const { calls, exec: execFake } = fakePrograms({ version: "14.19 (Homebrew)" });
    const pg = await Postgres.start(deps(execFake), SETUP, place());
    expect(pg.version).toBe("14.19");
    expect(calls[1]!.args.filter((arg) => arg.includes("locale"))).toEqual(["--locale=C"]);
  });

  it("makes new databases in place of old ones, setting the tests' role back first, and takes plain names only", async () => {
    const { calls, exec: execFake } = fakePrograms();
    const pg = await Postgres.start(deps(execFake), SETUP, place());
    await pg.fresh(["t", "suite_1"]);
    expect(calls).toHaveLength(5);
    expect(calls[4]!.program).toBe("psql");
    expect(String(calls[4]!.options.input).split("\n")).toEqual([
      "ALTER ROLE postgres WITH LOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1 PASSWORD 't' VALID UNTIL 'infinity';",
      "ALTER ROLE postgres RESET ALL;",
      "DROP DATABASE IF EXISTS t WITH (FORCE);",
      "CREATE DATABASE t OWNER postgres;",
      "DROP DATABASE IF EXISTS suite_1 WITH (FORCE);",
      "CREATE DATABASE suite_1 OWNER postgres;",
      "",
    ]);
    for (const name of ["t; DROP ROLE postgres", "Suite", "1st", "", "a".repeat(42)]) {
      await expect(pg.fresh(["t", name])).rejects.toThrow(/^Not a database name/);
    }
    expect(calls).toHaveLength(5);
  });

  it("stops fast, and at once when a fast stop fails", async () => {
    const log = new RunLog(() => 0, () => undefined);
    const { calls, exec: execFake } = fakePrograms({ stop: [failed("pg_ctl: server does not shut down")] });
    const folder = place();
    const pg = await Postgres.start(deps(execFake, log), SETUP, folder);
    await pg.stop();
    expect(calls.slice(4).map((call) => call.args)).toEqual([
      ["stop", `--pgdata=${folder}/data`, "--mode=fast", "--wait", "--timeout=20", "--silent"],
      ["stop", `--pgdata=${folder}/data`, "--mode=immediate", "--wait", "--timeout=10", "--silent"],
    ]);
    expect(log.tail(2_000)).toContain("Stopping Postgres:\n00:00:00 pg_ctl: server does not shut down");
  });

  it("says what the server logged when it would not start", async () => {
    const log = new RunLog(() => 0, () => undefined);
    const folder = place();
    const { calls, exec: execFake } = fakePrograms({
      start: () => {
        writeFileSync(path.join(folder, "server.log"), 'FATAL:  could not bind IPv4 address "127.0.0.1": Address in use\n');
        return failed("pg_ctl: could not start server");
      },
    });
    await expect(Postgres.start(deps(execFake, log), SETUP, folder)).rejects.toThrow("Starting Postgres failed.");
    expect(log.tail(2_000)).toContain('FATAL:  could not bind IPv4 address "127.0.0.1": Address in use');
    expect(calls.map((call) => call.program)).not.toContain("psql");
  });

  it("refuses a folder or programs that Postgres's settings could not name as they are", async () => {
    const { calls, exec: execFake } = fakePrograms();
    const parent = path.dirname(place());
    for (const folder of [path.join(parent, "with space"), path.join(parent, "it's"), "relative/pg"]) {
      await expect(Postgres.start(deps(execFake), SETUP, folder)).rejects.toThrow("The database's folder has a name Postgres cannot be given.");
    }
    await expect(Postgres.start(deps(execFake), { ...SETUP, bin: "/opt/pg bin" }, path.join(parent, "pg"))).rejects.toThrow(
      "The database's folder has a name Postgres cannot be given.",
    );
    expect(calls).toEqual([]);
  });

  it("takes its setup from the image's environment, and runs only as a user of its own", () => {
    const env = { AUTOPILOT_POSTGRES_BIN: "/usr/lib/postgresql/16/bin", AUTOPILOT_POSTGRES_UID: "1003", AUTOPILOT_POSTGRES_GID: "1003" };
    expect(postgresSetup(env)).toEqual({
      bin: "/usr/lib/postgresql/16/bin",
      user: { uid: 1003, gid: 1003, home: "/var/lib/postgresql" },
      port: 5432,
    });
    expect(postgresSetup({})).toBeNull();
    expect(postgresSetup({ ...env, AUTOPILOT_POSTGRES_BIN: "" })).toBeNull();
    expect(postgresSetup({ ...env, AUTOPILOT_POSTGRES_UID: "0" })).toBeNull();
    expect(postgresSetup({ ...env, AUTOPILOT_POSTGRES_GID: "postgres" })).toBeNull();
  });
});

// --- a real one ----------------------------------------------------------------------------

const AGENT_UID = Number(process.env.AUTOPILOT_TEST_AGENT_UID) || undefined;
const AS_ROOT = process.getuid?.() === 0;
/** In the image: its own Postgres, as its own user. Elsewhere, a Postgres installed on the machine, as the test's user. */
const REAL: PostgresSetup | null = AS_ROOT
  ? postgresSetup(process.env)
  : (() => {
      const bin = [process.env.AUTOPILOT_POSTGRES_BIN, "/usr/lib/postgresql/16/bin", "/opt/homebrew/opt/postgresql@14/bin"].find(
        (one): one is string => Boolean(one) && existsSync(path.join(one!, "initdb")),
      );
      return bin ? { bin, user: { home: tmpdir() }, port: 0 } : null;
    })();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("No port."))));
    });
  });
}

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/** Who a process runs as. */
function ownerOf(pid: number): number {
  if (existsSync(`/proc/${pid}/status`)) {
    return Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
  }
  return Number(execFileSync("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf8" }).trim());
}

/** Go, where it is installed: in the worker's image, or on a developer's machine. */
const GO: string | null = (() => {
  try {
    return execFileSync("bash", ["-c", "command -v go"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
})();

describe.skipIf(REAL === null || (AS_ROOT && AGENT_UID === undefined))("a real Postgres", () => {
  it("starts as its own user, which the agent reaches only as the tests' role through TEST_DATABASE_URL, and stops", { timeout: 180_000 }, async () => {
    const setup = { ...REAL!, port: await freePort() };
    // A short folder: a socket's path has a limit, which a Mac's temporary folder nears.
    const folder = place("/tmp/apg-");
    const log = new RunLog(Date.now, () => undefined);
    const pg = await Postgres.start({ exec, log, path: process.env.PATH ?? "/usr/bin:/bin", within: (ms) => ms }, setup, folder);
    try {
      expect(pg.version).toMatch(AS_ROOT ? /^16\.\d+$/ : /^\d+\.\d+$/);
      const pid = Number(readFileSync(path.join(folder, "data", "postmaster.pid"), "utf8").split("\n")[0]);
      expect(ownerOf(pid)).toBe(AS_ROOT ? setup.user.uid : process.getuid!());
      await pg.fresh(["t", "suite_1"]);

      // What a test does: its command as the agent, the address in its environment.
      const agent = AS_ROOT ? { uid: AGENT_UID, gid: AGENT_UID } : {};
      const asAgent = (url: string, sql: string) =>
        exec("bash", ["-c", 'exec "$1" -X -At -v ON_ERROR_STOP=1 -d "$TEST_DATABASE_URL" -c "$2"', "bash", pg.psql, sql], {
          cwd: "/",
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp", TEST_DATABASE_URL: url },
          timeoutMs: 30_000,
          ...agent,
        });
      const said = await asAgent(pg.url("suite_1"), "select current_user, current_database(), inet_server_addr(), uuid_generate_v4() is not null, current_setting('TimeZone')");
      expect(said.stderr).toBe("");
      expect(said.stdout.trim()).toBe("postgres|suite_1|127.0.0.1|t|UTC");
      // The role may make databases of its own, as some of the backend's tests do.
      expect((await asAgent(pg.url("t"), "create database made_by_a_test")).code).toBe(0);

      // Not as the superuser over TCP, and not with another password.
      const port = setup.port;
      expect((await asAgent(`postgres://autopilot@127.0.0.1:${port}/postgres?sslmode=disable`, "select 1")).code).not.toBe(0);
      expect((await asAgent(`postgres://postgres:wrong@127.0.0.1:${port}/t?sslmode=disable`, "select 1")).code).not.toBe(0);
      if (AS_ROOT) {
        // Not through the socket either, and the agent cannot stop the server.
        const socket = await exec(pg.psql, ["-X", "-At", "-h", path.join(folder, "socket"), "-p", String(port), "-U", "autopilot", "-d", "postgres", "-c", "select 1"], {
          cwd: "/",
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          timeoutMs: 30_000,
          uid: AGENT_UID,
          gid: AGENT_UID,
        });
        expect(socket.code).not.toBe(0);
        const kill = await exec("bash", ["-c", 'kill -TERM "$1"', "bash", String(pid)], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, uid: AGENT_UID, gid: AGENT_UID });
        expect(kill.code).not.toBe(0);
        expect(statSync(folder).uid).toBe(setup.user.uid);
      }

      // What a command did to the role is undone before the next database; what was in one is gone.
      expect((await asAgent(pg.url("suite_1"), "create table left_over (id int); alter role postgres set search_path = nowhere; alter role postgres password 'changed'")).code).toBe(0);
      await pg.fresh(["suite_1"]);
      expect((await asAgent(pg.url("suite_1"), "select count(*) from pg_tables where tablename = 'left_over'")).stdout.trim()).toBe("0");
      expect((await asAgent(pg.url("suite_1"), "show search_path")).stdout.trim()).toBe('"$user", public');
    } finally {
      await pg.stop();
    }
    expect(await listening(setup.port)).toBe(false);
    expect(existsSync(path.join(folder, "data", "postmaster.pid"))).toBe(false);
  });

  /** A started Postgres with the migrated database of a run, "suite_1", holding two rows. */
  async function withSuiteDatabase(use: (pg: Postgres, env: Record<string, string>) => Promise<void>) {
    const setup = { ...REAL!, port: await freePort() };
    const pg = await Postgres.start(
      { exec, log: new RunLog(Date.now, () => undefined), path: process.env.PATH ?? "/usr/bin:/bin", within: (ms) => ms },
      setup,
      place("/tmp/apg-"),
    );
    try {
      await pg.fresh(["suite_1"]);
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: AS_ROOT ? "/home/agent" : (process.env.HOME ?? "/tmp"),
        TEST_DATABASE_URL: pg.url("suite_1"),
        AUTOPILOT_OWN_DATABASE: OWN_DATABASE,
        AUTOPILOT_PSQL: pg.psql,
      };
      expect((await sql(pg, pg.url("suite_1"), "create table things (id int); insert into things values (1), (2)")).code).toBe(0);
      await use(pg, env);
    } finally {
      await pg.stop();
    }
  }

  const agent = AS_ROOT ? { uid: AGENT_UID, gid: AGENT_UID } : {};
  const sql = (pg: Postgres, url: string, query: string) =>
    exec(pg.psql, ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-d", url, "-c", query], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 30_000, ...agent });

  /** A folder the agent can read, for programs and a module of the test's own. */
  function open(prefix: string): string {
    const folder = mkdtempSync(prefix);
    chmodSync(folder, 0o755);
    folders.push(folder);
    return folder;
  }

  it("gives the agent a fresh scratch copy of its database on demand, and reaches no other server", { timeout: 180_000 }, async () => {
    await withSuiteDatabase(async (pg, env) => {
      const program = await writeScratchProgram(open("/tmp/aps-"), pg.psql);
      expect(program).toBeDefined();
      const run = (url: string) =>
        exec(program!, [], { cwd: "/", env: { PATH: env.PATH!, HOME: env.HOME!, TEST_DATABASE_URL: url }, timeoutMs: 30_000, ...agent });
      const made = await run(pg.url("suite_1"));
      expect(made.code).toBe(0);
      const copy = made.stdout.trim();
      expect(copy).toMatch(/^postgres:\/\/postgres:t@127\.0\.0\.1:\d+\/scratch_\d+_\d+\?sslmode=disable$/);
      // A copy of its own: the rows of the one it was made from, and changes that stay in it.
      expect((await sql(pg, copy, "select count(*) from things")).stdout.trim()).toBe("2");
      expect((await sql(pg, copy, "delete from things")).code).toBe(0);
      expect((await sql(pg, pg.url("suite_1"), "select count(*) from things")).stdout.trim()).toBe("2");
      // Only this container's test server, and a database name as Autopilot makes them.
      for (const elsewhere of [
        "postgres://postgres:t@10.0.0.5:5432/suite_1",
        "postgres://postgres:t@localhost:5432/suite_1",
        "postgres://postgres:t@example.com/@127.0.0.1:5432/suite_1",
        `postgres://postgres:t@127.0.0.1:${new URL(pg.url("suite_1")).port}/suite_1;drop`,
        "",
      ]) {
        const refused = await run(elsewhere);
        expect(refused.code).toBe(2);
        expect(refused.stdout).toBe("");
      }
    });
  });

  it("gives each Go package's tests a copy of the migrated database of their own, dropped when they end", { timeout: 180_000 }, async () => {
    await withSuiteDatabase(async (pg, env) => {
      const bins = open("/tmp/apb-");
      // A package's test binary that reads TEST_DATABASE_URL, and one that never names it.
      const reads = path.join(bins, "reads.test");
      writeFileSync(reads, '#!/bin/bash\n"$AUTOPILOT_PSQL" -X -q -At -d "$TEST_DATABASE_URL" -c "insert into things values (3)" -c "select current_database(), count(*) from things"\nexit "$1"\n', { mode: 0o755 });
      const never = path.join(bins, "never.test");
      writeFileSync(never, '#!/bin/bash\nname=TEST_DATABASE; name="${name}_URL"; echo "${!name}"\n', { mode: 0o755 });
      // As go test runs each binary through -exec: the flag's words, then the binary and its arguments.
      const words = splitAsGo(OWN_DATABASE_EXEC);
      expect(words).toEqual(["bash", "-c", 'eval "$AUTOPILOT_OWN_DATABASE"', "autopilot-own-database"]);
      const run = (...args: string[]) => exec(words[0]!, [...words.slice(1), ...args], { cwd: bins, env, timeoutMs: 60_000, ...agent });

      const first = await run(reads, "3");
      expect(first.stderr).toBe("");
      // Its own copy, with what the migrations made, and the binary's status as its own.
      expect(first.stdout.trim()).toMatch(/^suite_1_\d+\|3$/);
      expect(first.code).toBe(3);
      const second = await run(reads, "0");
      expect(second.code).toBe(0);
      expect(second.stdout.trim()).toMatch(/^suite_1_\d+\|3$/);
      // The migrated database is as it was, and no copy is left.
      expect((await sql(pg, pg.url("suite_1"), "select count(*) from things")).stdout.trim()).toBe("2");
      expect((await sql(pg, pg.url("suite_1"), "select count(*) from pg_database where datname like 'suite\\_1\\_%'")).stdout.trim()).toBe("0");

      const bare = await run(never);
      expect(bare.code).toBe(0);
      expect(bare.stdout.trim()).toBe(pg.url("suite_1"));
    });
  });

  it.skipIf(GO === null)("runs go test's binaries through it, as the full suite does", { timeout: 300_000 }, async () => {
    await withSuiteDatabase(async (pg, env) => {
      const module = open("/tmp/apm-");
      writeFileSync(path.join(module, "go.mod"), "module example.com/own\n\ngo 1.21\n");
      writeFileSync(
        path.join(module, "own_test.go"),
        'package own\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestDatabase(t *testing.T) {\n\tt.Log("database: " + os.Getenv("TEST_DATABASE_URL"))\n}\n',
      );
      const ran = await exec(GO!, ["test", "-count=1", "-v", "-exec", OWN_DATABASE_EXEC, "./..."], {
        cwd: module,
        env: { ...env, GOTOOLCHAIN: "local" },
        timeoutMs: 240_000,
        ...agent,
      });
      expect(ran.stderr + ran.stdout).toMatch(new RegExp(`database: postgres://postgres:t@127\\.0\\.0\\.1:\\d+/suite_1_\\d+\\?sslmode=disable`));
      expect(ran.code).toBe(0);
      expect((await sql(pg, pg.url("suite_1"), "select count(*) from pg_database where datname like 'suite\\_1\\_%'")).stdout.trim()).toBe("0");
    });
  });

  // --- the go test Claude Code runs: GOFLAGS, and the program it names -----------------------
  //
  // In the image, runner.test.ts runs beside this file, and ends every process of the agent's after
  // each of its runs (pkill -U). So these tests run go and the program as the test's own user, which
  // changes nothing in what they do, and only the look at the agent's rights runs as the agent.

  /** What ownDatabaseFlags needs of the runner, with the test's own user as the agent, at home in `home`. */
  const kitOf = (home: string) =>
    ({
      ctx: { exec, log: new RunLog(Date.now, () => undefined), path: process.env.PATH ?? "/usr/bin:/bin", agent: { home } },
      within: (ms: number) => ms,
      describe: (error: unknown) => String(error),
    }) as unknown as StepKit;
  /** SQL as the tests' role, as the test's own user. */
  const query = (pg: Postgres, sql: string) =>
    exec(pg.psql, ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-d", pg.url("suite_1"), "-c", sql], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 30_000 });
  const copiesLeft = async (pg: Postgres) => (await query(pg, "select count(*) from pg_database where datname like 'suite\\_1\\_%'")).stdout.trim();

  it("runs a package's tests through the program alone with a copy of their own, anything else as it is", { timeout: 180_000 }, async () => {
    await withSuiteDatabase(async (pg) => {
      const home = open("/tmp/aph-");
      const folder = open("/tmp/apr-");
      await ownDatabaseFlags(kitOf(home), pg.psql, folder);
      const program = path.join(folder, OWN_DATABASE_FILE);
      expect(readFileSync(program, "utf8")).toBe(ownDatabaseProgram(pg.psql));
      const bins = open("/tmp/apb-");
      // A package's tests, as go test names them, and a program of go run's, both reading TEST_DATABASE_URL.
      const tests = path.join(bins, "reads.test");
      writeFileSync(tests, `#!/bin/bash\n"${pg.psql}" -X -q -At -d "$TEST_DATABASE_URL" -c "insert into things values (3)" -c "select current_database(), count(*) from things"\nexit "$1"\n`, { mode: 0o755 });
      const other = path.join(bins, "reads");
      writeFileSync(other, `#!/bin/bash\n"${pg.psql}" -X -q -At -d "$TEST_DATABASE_URL" -c "select current_database()"\n`, { mode: 0o755 });
      // Claude Code's environment, as far as the tests go: the address, and nothing of OWN_DATABASE's.
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TEST_DATABASE_URL: pg.url("suite_1") };
      const run = (...args: string[]) => exec(program, args, { cwd: bins, env, timeoutMs: 60_000 });

      const own = await run(tests, "3");
      expect(own.stderr).toBe("");
      expect(own.stdout.trim()).toMatch(/^suite_1_\d+\|3$/);
      expect(own.code).toBe(3);
      const asItIs = await run(other);
      expect(asItIs.stdout.trim()).toBe("suite_1");
      expect(asItIs.code).toBe(0);
      expect((await query(pg, "select count(*) from things")).stdout.trim()).toBe("2");
      expect(await copiesLeft(pg)).toBe("0");

      if (AS_ROOT) {
        // The agent may read the program and run it, and cannot change it, move it or remove it.
        const tried = await exec(
          "bash",
          ["-c", '[ -r "$1" ] && echo read; [ -x "$1" ] && echo run; { echo >> "$1"; } 2>/dev/null && echo wrote; chmod 777 "$1" 2>/dev/null && echo changed; mv "$1" "$1.moved" 2>/dev/null && echo moved; rm -f "$1" 2>/dev/null && echo removed', "bash", program],
          { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, ...agent },
        );
        expect(tried.stdout).toBe("read\nrun\n");
        expect(statSync(program).uid).toBe(0);
        expect(statSync(program).mode & 0o777).toBe(0o755);
      }
    });
  });

  it.skipIf(GO === null)("gives the go test Claude Code runs a copy for each package through GOFLAGS, and keeps Go's own flags", { timeout: 300_000 }, async () => {
    await withSuiteDatabase(async (pg) => {
      // Go's settings hold a flag already: it is kept.
      const settings = open("/tmp/aph-");
      const PATH = process.env.PATH ?? "/usr/bin:/bin";
      expect((await exec(GO!, ["env", "-w", "GOFLAGS=-count=1"], { cwd: "/", env: { PATH, HOME: settings }, timeoutMs: 60_000 })).code).toBe(0);
      const folder = open("/tmp/apr-");
      const goFlags = await ownDatabaseFlags(kitOf(settings), pg.psql, folder);
      expect(goFlags).toBe(`-count=1 -exec=${path.join(folder, OWN_DATABASE_FILE)}`);

      const module = open("/tmp/apm-");
      writeFileSync(path.join(module, "go.mod"), "module example.com/own\n\ngo 1.21\n");
      writeFileSync(
        path.join(module, "own_test.go"),
        'package own\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestDatabase(t *testing.T) {\n\tt.Log("database: " + os.Getenv("TEST_DATABASE_URL"))\n}\n',
      );
      mkdirSync(path.join(module, "show"), { mode: 0o755 });
      writeFileSync(
        path.join(module, "show", "main.go"),
        'package main\n\nimport (\n\t"fmt"\n\t"os"\n)\n\nfunc main() {\n\tfmt.Println("database: " + os.Getenv("TEST_DATABASE_URL"))\n}\n',
      );
      // Claude Code's environment, as far as the tests go: the address and GOFLAGS.
      const env = { PATH, HOME: process.env.HOME ?? "/tmp", GOTOOLCHAIN: "local", TEST_DATABASE_URL: pg.url("suite_1"), GOFLAGS: goFlags! };
      const go = (...args: string[]) => exec(GO!, args, { cwd: module, env, timeoutMs: 240_000 });

      const tested = await go("test", "-v", "./...");
      expect(tested.stdout).toMatch(/database: postgres:\/\/postgres:t@127\.0\.0\.1:\d+\/suite_1_\d+\?sslmode=disable\n/);
      expect(tested.code).toBe(0);
      // An -exec on the command line wins over GOFLAGS'.
      const given = await go("test", "-v", "-exec=env", "./...");
      expect(given.stdout).toContain(`database: ${pg.url("suite_1")}\n`);
      expect(given.code).toBe(0);
      // go run takes GOFLAGS' -exec too: its program runs as it is.
      const ran = await go("run", "./show");
      expect(ran.stdout).toBe(`database: ${pg.url("suite_1")}\n`);
      expect(ran.code).toBe(0);
      // go build and go vet have no -exec, and leave GOFLAGS' aside.
      expect((await go("build", "./...")).code).toBe(0);
      expect((await go("vet", "./...")).code).toBe(0);
      expect(await copiesLeft(pg)).toBe("0");
    });
  });
});

/** Go's own split of a flag such as -exec (cmd/internal/quoted): at spaces, '' or "" around a word, no escapes. */
function splitAsGo(text: string): string[] {
  const words: string[] = [];
  let rest = text;
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest === "") return words;
    const quote = rest[0] === "'" || rest[0] === '"' ? rest[0] : null;
    if (quote !== null) {
      const end = rest.indexOf(quote, 1);
      if (end < 0) throw new Error(`An unended ${quote} in ${text}`);
      words.push(rest.slice(1, end));
      rest = rest.slice(end + 1);
    } else {
      const end = rest.search(/\s/);
      words.push(end < 0 ? rest : rest.slice(0, end));
      rest = end < 0 ? "" : rest.slice(end);
    }
  }
}

