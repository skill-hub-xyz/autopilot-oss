import { constants } from "node:fs";
import { chmod, mkdir, open, stat } from "node:fs/promises";
import path from "node:path";
import type { Exec, ExecResult } from "../exec";
import type { RunLog } from "../log";
import type { Identity } from "../runner";

/**
 * The scanners' own user.
 *
 * A scanner reads files nobody has vetted: any repository's code, its lockfiles, its images. A
 * fault in a scanner is a way for such a file to run what it likes. So every scanner runs as a
 * user of its own (`scanner` in the image), which is not the runner's, the agent's or the
 * reviewer's, and has nothing worth taking within reach:
 *
 * - its environment is written out here and holds no token, no key and no address of a proxy:
 *   PATH, HOME, a folder for temporary files, and the switches that keep a scanner offline;
 * - it can read the tree it scans and the vulnerability data, and can change neither: the
 *   runner owns both;
 * - it writes in one folder of its own (`out`), and what it leaves there is read by the runner
 *   as data, up to a size, never through a link, and never run;
 * - when a scan is over, every process of that user is ended.
 * - it is started through the image's launcher, `no-network`, whose seccomp filter refuses it and
 *   everything it starts any socket but a Unix one, where the machine takes the filter (cutOff).
 *
 * The runner fetches the code and downloads the data itself: the GitHub token, the addresses
 * of the bucket and the repository's salt never reach a scanner. A scanner's findings are read
 * and turned into reports by the runner, which is also where a secret's value is hashed and
 * dropped.
 */

/**
 * The scanners' user, and the image's launcher that cuts a program off from the network
 * (no-network.c beside the Dockerfile; AUTOPILOT_SCANNER_NO_NETWORK names it). Unset where the
 * image has none: the scanners then run as they always have, and the scan says so.
 */
export interface ScannerIdentity extends Identity {
  noNetwork?: string;
}

/** What the scanners' user needs of whoever runs it: a task's context has it, and a coding run's. */
export interface ScannerHost {
  exec: Exec;
  log: RunLog;
  /** PATH for every program started. */
  path: string;
  /** The scanners' own user. Unset where the image has none: then nothing is scanned. */
  scanner?: ScannerIdentity;
  /** Nothing runs past this time (epoch milliseconds). */
  deadlineAt: number;
  now(): number;
  /**
   * Set once per scan by cutOff: the launcher every scanner is started through, or null where
   * this machine refused its filter. Unset: not asked, and the scanners are started as they are.
   */
  launcher?: string | null;
}

/** Said when the image has no user for the scanners. Nothing is scanned as anybody else. */
export const NO_SCANNER_USER = "The worker image has no user for the scanners, so nothing was scanned.";

/** The scanners' user. Throws when the image has none: a scanner never runs as the runner. */
export function scannerOf(host: Pick<ScannerHost, "scanner">): ScannerIdentity {
  if (!host.scanner) throw new Error(NO_SCANNER_USER);
  return host.scanner;
}

/** The folders of one scan, all under one folder the runner owns. */
export interface ScanFolders {
  /** The repository's files at the commit. The runner's: a scanner reads them and cannot change them. */
  tree: string;
  /** The vulnerability data's pieces. The runner's too. */
  data: string;
  /** The scanners' own: every report is written here, and temporary files under `tmp` in it. */
  out: string;
}

/**
 * The first folder from `dir` up to `/` that others may not pass through, or null when every
 * one of them is open. The scanners' user is one of those others: a folder closed on the way
 * refuses it every path below, though a program started in a folder below still runs there.
 */
export async function closedOnTheWay(dir: string): Promise<string | null> {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (((await stat(at)).mode & 0o001) === 0) return at;
    if (path.dirname(at) === at) return null;
  }
}

/** Said when the scanners' user cannot reach its own folders: one plain reason, not four scanners' errors. */
export const closedFolder = (dir: string): string =>
  `The scanners' user cannot reach its folders: ${dir} is closed to it, so nothing was scanned.`;

/**
 * Makes a scan's folders under `root`, a folder the runner owns. `root` is opened for others to
 * pass through, as the scanners' user must; only `out` is given to that user. Every folder above
 * `root` must be open to pass through already (the caller's: a task's work folder is made
 * closed, see main.ts): where one is not, it throws, naming it, before any scanner is started.
 */
export async function layOut(host: ScannerHost, root: string): Promise<ScanFolders> {
  const scanner = scannerOf(host);
  const folders: ScanFolders = { tree: path.join(root, "tree"), data: path.join(root, "data"), out: path.join(root, "out") };
  await chmod(root, 0o755);
  // Only where the scanners run as a user of their own: a stand-in run as the runner reaches all.
  if (scanner.uid !== undefined) {
    const closed = await closedOnTheWay(root);
    if (closed !== null) throw new Error(closedFolder(closed));
  }
  await mkdir(folders.tree, { mode: 0o755 });
  await mkdir(folders.data, { mode: 0o755 });
  await mkdir(folders.out, { mode: 0o700 });
  await mkdir(path.join(folders.out, "tmp"), { mode: 0o700 });
  if (scanner.uid !== undefined) {
    const run = await host.exec("chown", ["-R", `${scanner.uid}:${scanner.gid ?? scanner.uid}`, folders.out], {
      env: { PATH: host.path, LANG: "C.UTF-8" },
      timeoutMs: within(host, 60_000),
    });
    if (run.code !== 0) {
      host.log.output("chown", run.stderr);
      throw new Error("The scanners' folder could not be handed to their user.");
    }
  }
  return folders;
}

/** A name no variable of a scanner's environment may have: a credential's, a proxy's, or one of Autopilot's own. */
const NOT_FOR_A_SCANNER = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PROXY|^AWS_|^AUTOPILOT_|^CLAUDE_|^CODEX_|^GITHUB_|^GH_/i;

/**
 * The whole environment of a scanner: nothing is inherited. `switches` are a scanner's own
 * settings, such as the ones that keep it offline. A name that reads like a credential's, or a
 * proxy's, is refused: nothing of the kind is ever handed to a scanner.
 */
export function scannerEnv(
  host: ScannerHost,
  folders: Pick<ScanFolders, "out">,
  switches: Readonly<Record<string, string>> = {},
): Record<string, string> {
  for (const name of Object.keys(switches)) {
    if (NOT_FOR_A_SCANNER.test(name)) throw new Error(`A scanner is not given ${name}.`);
  }
  return {
    ...switches,
    PATH: host.path,
    HOME: scannerOf(host).home,
    LANG: "C.UTF-8",
    TMPDIR: path.join(folders.out, "tmp"),
    NO_COLOR: "1",
  };
}

/** No step gets more time than there is left. */
const within = (host: Pick<ScannerHost, "deadlineAt" | "now">, ms: number): number =>
  Math.max(1_000, Math.min(ms, host.deadlineAt - host.now()));

/**
 * Runs one scanner as the scanners' user, in the tree unless `cwd` says otherwise. How it ended
 * is for the caller to read: a scanner that finds something often ends with a status of its own.
 */
export async function runScanner(
  host: ScannerHost,
  folders: ScanFolders,
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; switches?: Readonly<Record<string, string>>; cwd?: string; maxBytes?: number },
): Promise<ExecResult> {
  const scanner = scannerOf(host);
  // Through the launcher where this scan has one: the filter it puts on is kept by the scanner
  // and everything it starts. It finds the scanner on the PATH given here, as exec would.
  const [program, argv] = host.launcher ? [host.launcher, [command, ...args]] : [command, args];
  return await host.exec(program, argv, {
    cwd: options.cwd ?? folders.tree,
    env: scannerEnv(host, folders, options.switches),
    uid: scanner.uid,
    gid: scanner.gid,
    timeoutMs: within(host, options.timeoutMs),
    maxBytes: options.maxBytes,
  });
}

/**
 * Reads what a scanner left in `out`, by its file's name, as data. Null when there is no such
 * file, or it is not a plain file of at most `maxBytes`: a link is never followed, so a scanner
 * cannot have the runner read a file of its own for it.
 */
export async function readOut(folders: Pick<ScanFolders, "out">, name: string, maxBytes: number): Promise<Buffer | null> {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return null;
  let file;
  try {
    file = await open(path.join(folders.out, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    // Asked of the open file, not of the name: the name may be another file by now.
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const got = await file.read(bytes, read, bytes.length - read, read);
      if (got.bytesRead === 0) break;
      read += got.bytesRead;
    }
    return bytes.subarray(0, read);
  } finally {
    await file.close();
  }
}

/** The most of a failed scanner's last words kept in its note. The report keeps 300 characters of a note. */
export const LAST_WORDS_CHARS = 220;

/**
 * The end of what a scanner that failed said, on one line, for its note: what a person reads on
 * Security's Repositories tab and in Settings. Only its standard error is given here, never its
 * report: that is where a scanner says why it stopped, not what it found. Every credential's
 * shape, and every secret the run knows, is taken out, as from anything a program printed.
 */
export function lastWords(host: Pick<ScannerHost, "log">, text: string, maxChars = LAST_WORDS_CHARS): string {
  const lines = text
    .split(/\r?\n/)
    // Its colours and progress bars say nothing.
    .map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim())
    .filter((line) => line !== "" && !/^[\s\-=━─|#.]*$/.test(line));
  return host.log.cleanTail(lines.join(" | "), maxChars);
}

/** Said once in a scan's log when its scanners are started through the launcher. */
export const CUT_OFF = "The scanners run cut off from the network.";

/** Said once in a scan's log, and on the scan, when they cannot be: why, and what still holds. */
export const notCutOff = (why: string): string =>
  `The scanners could not be cut off from the network on this machine: ${why.replace(/[.\s]+$/, "")}. They ran offline by their own switches only.`;

/**
 * Asks, once per scan and before the first scanner, whether this machine takes the launcher's
 * filter: `no-network --check`, as the scanners' user, which installs it and runs nothing. The
 * host it answers starts every scanner through the launcher when it does. When it does not (no
 * launcher in the image, or the kernel refuses the filter: exit 70), the scanners are started as
 * they always were, and `notCutOff` says why: a protection that is new does not stop Security
 * from scanning on a machine that refuses it. Either way it is said once in the log.
 */
export async function cutOff(host: ScannerHost): Promise<{ host: ScannerHost; notCutOff?: string }> {
  const scanner = scannerOf(host);
  const plain: ScannerHost = { exec: host.exec, log: host.log, path: host.path, scanner, deadlineAt: host.deadlineAt, now: () => host.now() };
  let why: string;
  if (!scanner.noNetwork) {
    why = "the worker image has no launcher for them";
  } else {
    try {
      const ran = await host.exec(scanner.noNetwork, ["--check"], {
        env: { PATH: host.path, HOME: scanner.home, LANG: "C.UTF-8" },
        uid: scanner.uid,
        gid: scanner.gid,
        timeoutMs: within(host, 30_000),
        maxBytes: 4_000,
      });
      if (ran.code === 0) {
        host.log.step(CUT_OFF);
        return { host: { ...plain, launcher: scanner.noNetwork } };
      }
      const said = lastWords(host, ran.stderr).replace(/^no-network: /, "");
      why = said || (ran.timedOut ? "its check ran out of time" : `its check ended with ${ran.code === null ? (ran.signal ?? "a signal") : `exit status ${ran.code}`}`);
    } catch {
      why = "its launcher could not be started";
    }
  }
  const line = notCutOff(why);
  host.log.step(line);
  return { host: { ...plain, launcher: null }, notCutOff: line };
}

/** Ends every process of the scanners' user. It never fails: the container ends with the task anyway. */
export async function stopScanners(host: ScannerHost): Promise<void> {
  const uid = host.scanner?.uid;
  if (uid === undefined) return;
  try {
    await host.exec("pkill", ["-KILL", "-U", String(uid)], { env: { PATH: host.path, LANG: "C.UTF-8" }, timeoutMs: 10_000 });
  } catch {
    // No pkill, or nothing to end.
  }
}
