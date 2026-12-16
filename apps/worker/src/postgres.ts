import { appendFile, chown, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Exec, ExecResult } from "./exec";
import type { RunLog } from "./log";
import type { Identity } from "./runner";

/**
 * A throwaway Postgres for one run's tests. The backend's database tests read TEST_DATABASE_URL
 * and skip without it (see TestSuite.database in core).
 *
 * The cluster is made for the run, in the run's own folder, and goes with the container. It
 * holds test data only: nothing in it is real, its one password included.
 *
 * - The server runs as its own user (postgres in the image): not the runner, not the agent and
 *   not the reviewer. The agent cannot stop it, signal it or read its files.
 * - It listens on 127.0.0.1 only. Its socket is in a folder only its own user can enter, and
 *   only through that socket does anyone reach its superuser: the runner, which makes the
 *   databases.
 * - The tests reach it over TCP as an ordinary role that may create databases (some tests make
 *   their own). The runner sets that role back to how it was made before each database it makes,
 *   so nothing an earlier command did to it carries over into Autopilot's own test runs.
 *
 * The role's name and password are the ones the backend's own developers use (a test there takes
 * them from the start of the address, `postgres://postgres:t@HOST:PORT/DB`), and so is the
 * database `t` that such a test opens by name.
 */

export interface PostgresSetup {
  /** The folder of initdb, pg_ctl, postgres and psql. */
  bin: string;
  /** Who the server runs as. Without a uid, everything runs as one user (tests, a developer's machine). */
  user: Identity;
  /** The port on 127.0.0.1. */
  port: number;
}

/** What the cluster needs from the runner. */
export interface PostgresDeps {
  exec: Exec;
  log: RunLog;
  /** PATH for the programs it starts. */
  path: string;
  /** No step gets more time than the run has left. */
  within(ms: number): number;
}

/** The role the tests connect as, and its password: test data only. */
export const TEST_ROLE = "postgres";
export const TEST_PASSWORD = "t";
/** The database a test of the backend's opens by its name, whatever the address names. */
export const FIXED_DATABASE = "t";
/** The cluster's superuser. Only the runner connects as it, through the socket. */
const ADMIN_ROLE = "autopilot";
/** The port the backend's tests fall back on when they cannot read one from the address. */
export const POSTGRES_PORT = 5432;

const DATABASE_NAME = /^[a-z][a-z0-9_]{0,40}$/;
/** A path Postgres's settings and pg_ctl's command line take as it is, and GOFLAGS too: no quote, no space. */
export const PLAIN_PATH = /^\/[A-Za-z0-9._/@+-]+$/;

/** The setup the image gives in its environment (see the Dockerfile), or null without one. */
export function postgresSetup(env: NodeJS.ProcessEnv): PostgresSetup | null {
  const bin = env.AUTOPILOT_POSTGRES_BIN;
  const uid = Number.parseInt(env.AUTOPILOT_POSTGRES_UID ?? "", 10);
  const gid = Number.parseInt(env.AUTOPILOT_POSTGRES_GID ?? "", 10);
  if (!bin || !Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid <= 0) return null;
  return { bin, user: { uid, gid, home: "/var/lib/postgresql" }, port: POSTGRES_PORT };
}

export class Postgres {
  private constructor(
    private readonly deps: PostgresDeps,
    private readonly setup: PostgresSetup,
    /** The cluster's folder: its data, its socket and its log. */
    readonly folder: string,
    /** The server's version, such as "16.16". */
    readonly version: string,
  ) {}

  private get data(): string {
    return path.join(this.folder, "data");
  }

  private get socket(): string {
    return path.join(this.folder, "socket");
  }

  private get serverLog(): string {
    return path.join(this.folder, "server.log");
  }

  /**
   * Makes the cluster in `folder` (which must not exist yet), starts it, and makes the tests'
   * role. Throws when it cannot: the run goes on without a database. The databases themselves
   * come from `fresh`.
   */
  static async start(deps: PostgresDeps, setup: PostgresSetup, folder: string): Promise<Postgres> {
    if (!PLAIN_PATH.test(folder) || !PLAIN_PATH.test(setup.bin)) {
      throw new Error("The database's folder has a name Postgres cannot be given.");
    }
    // Closed to everyone but the server's user: its files, and the socket that leads to its superuser.
    await mkdir(folder, { mode: 0o700 });
    const { uid, gid } = setup.user;
    if (uid !== undefined) await chown(folder, uid, gid ?? uid);
    const probe = new Postgres(deps, setup, folder, "");
    const said = await probe.run("postgres", ["--version"], { what: "Reading Postgres's version", timeoutMs: 30_000 });
    const version = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/.exec(said.stdout);
    if (!version) throw new Error("Postgres's version could not be read.");
    const major = Number(version[1]);
    const pg = new Postgres(deps, setup, folder, version[2] === undefined ? `${major}` : `${major}.${version[2]}`);
    await pg.run(
      "initdb",
      [
        `--pgdata=${pg.data}`,
        `--username=${ADMIN_ROLE}`,
        "--auth-local=trust",
        "--auth-host=reject",
        "--encoding=UTF8",
        "--locale=C",
        // The order production sorts text in (en-US), without a system locale to install.
        // Postgres 14, on a developer's machine, has no such choice: it sorts as C.
        ...(major >= 15 ? ["--locale-provider=icu", "--icu-locale=en-US"] : []),
        "--no-instructions",
        "--no-sync",
      ],
      { what: "Making the database cluster", timeoutMs: 2 * 60_000 },
    );
    await mkdir(pg.socket, { mode: 0o700 });
    if (uid !== undefined) await chown(pg.socket, uid, gid ?? uid);
    // Test data only, thrown away with the run: nothing is worth waiting for a disk for.
    await appendFile(
      path.join(pg.data, "postgresql.conf"),
      [
        "",
        "# Autopilot: a throwaway cluster for one run's tests.",
        "listen_addresses = '127.0.0.1'",
        `port = ${setup.port}`,
        `unix_socket_directories = '${pg.socket}'`,
        "max_connections = 200",
        "fsync = off",
        "synchronous_commit = off",
        "full_page_writes = off",
        "timezone = 'UTC'",
        "log_timezone = 'UTC'",
        "",
      ].join("\n"),
    );
    await writeFile(path.join(pg.data, "pg_hba.conf"), HBA, { mode: 0o600 });
    try {
      await pg.run(
        "pg_ctl",
        ["start", `--pgdata=${pg.data}`, `--log=${pg.serverLog}`, "--wait", "--timeout=60", "--silent"],
        { what: "Starting Postgres", timeoutMs: 90_000 },
      );
    } catch (error) {
      // What the server said of itself, in its own folder, which nobody else can write to.
      deps.log.output("Postgres's log", await readFile(pg.serverLog, "utf8").catch(() => ""));
      throw error;
    }
    // uuid-ossp is in template1, so every database has it: the backend's migrations ask for it,
    // and on RDS only an administrator may create it (their documented prerequisite).
    await pg.sql(
      [
        `CREATE ROLE ${TEST_ROLE} LOGIN CREATEDB PASSWORD '${TEST_PASSWORD}';`,
        "\\connect template1",
        'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";',
      ],
      "Preparing the test role",
    );
    deps.log.step(`Started Postgres ${pg.version} for the tests on 127.0.0.1:${setup.port}`);
    return pg;
  }

  /** Its psql, for the agent to apply migrations with. */
  get psql(): string {
    return path.join(this.setup.bin, "psql");
  }

  /** The address of one of the cluster's databases, as the tests take it. */
  url(database: string): string {
    return `postgres://${TEST_ROLE}:${TEST_PASSWORD}@127.0.0.1:${this.setup.port}/${database}?sslmode=disable`;
  }

  /**
   * New, empty databases for the tests, in place of any of the same names. The test role is first
   * set back to how it was made: a command may have changed its password or its settings, and
   * that would otherwise fail or slow every test that runs after it.
   */
  async fresh(databases: readonly string[]): Promise<void> {
    for (const name of databases) {
      if (!DATABASE_NAME.test(name)) throw new Error(`Not a database name: ${name}`);
    }
    await this.sql(
      [
        `ALTER ROLE ${TEST_ROLE} WITH LOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1 PASSWORD '${TEST_PASSWORD}' VALID UNTIL 'infinity';`,
        `ALTER ROLE ${TEST_ROLE} RESET ALL;`,
        ...databases.flatMap((name) => [
          `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`,
          `CREATE DATABASE ${name} OWNER ${TEST_ROLE};`,
        ]),
      ],
      "Making a database for the tests",
    );
  }

  /** Stops the server. A run that ends without it loses nothing: the container goes. */
  async stop(): Promise<void> {
    const stopped = await this.exec(
      "pg_ctl",
      ["stop", `--pgdata=${this.data}`, "--mode=fast", "--wait", "--timeout=20", "--silent"],
      30_000,
    );
    if (stopped.code === 0) return;
    this.deps.log.output("Stopping Postgres", stopped.stderr || stopped.stdout);
    await this.exec("pg_ctl", ["stop", `--pgdata=${this.data}`, "--mode=immediate", "--wait", "--timeout=10", "--silent"], 15_000);
  }

  /** SQL as the superuser, through the socket, stopping at the first error. */
  private async sql(lines: readonly string[], what: string): Promise<void> {
    await this.run(
      "psql",
      ["-X", "-q", "-v", "ON_ERROR_STOP=1", "--no-password", "-h", this.socket, "-p", String(this.setup.port), "-U", ADMIN_ROLE, "-d", "postgres", "-f", "-"],
      { what, input: `${lines.join("\n")}\n`, timeoutMs: 60_000 },
    );
  }

  private async run(
    program: string,
    args: string[],
    options: { what: string; input?: string; timeoutMs: number },
  ): Promise<ExecResult> {
    const result = await this.exec(program, args, options.timeoutMs, options.input);
    if (result.code !== 0) {
      this.deps.log.output(options.what, result.stderr || result.stdout);
      throw new Error(`${options.what} failed${result.timedOut ? " (out of time)" : ""}.`);
    }
    return result;
  }

  /** One of Postgres's programs, as the server's user. */
  private exec(program: string, args: string[], timeoutMs: number, input?: string): Promise<ExecResult> {
    const { user } = this.setup;
    return this.deps.exec(path.join(this.setup.bin, program), args, {
      // Not inside the cluster's folder: a program of the server's user starts where it can go.
      cwd: "/",
      env: { PATH: this.deps.path, HOME: this.folder, LANG: "C.UTF-8", TZ: "UTC", PGTZ: "UTC" },
      uid: user.uid,
      gid: user.gid,
      input,
      timeoutMs: this.deps.within(timeoutMs),
    });
  }
}

/**
 * Who may connect, and how. The runner, as the superuser, through the socket (whose folder only
 * the server's user can enter, and the runner as root). The tests, as the test role, on
 * 127.0.0.1 with its password. Nobody else, in no other way.
 */
const HBA = [
  "# Autopilot: a throwaway cluster for one run's tests.",
  `local all ${ADMIN_ROLE} trust`,
  `host all ${TEST_ROLE} 127.0.0.1/32 scram-sha-256`,
  "",
].join("\n");
