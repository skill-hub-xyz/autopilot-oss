import { createHash, type Hash } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  KEPT_STOPS,
  RESUME_LIMITS,
  RUN_FOLDER,
  RUN_ID,
  SESSION_ID,
  isClaudeEffort,
  isModelId,
  isRecord,
  readRunSkills,
  type KeptFile,
  type KeptStop,
  type ResumePoint,
  type Resuming,
  type RunSkills,
  type SharedResume,
} from "@autopilot/core";
import type { Put } from "../events/transcript";
import type { Exec } from "../exec";
import { agentPatch, type SetAside } from "./commit";
import type { StepKit } from "./kit";
import { sessionFile, type KeptFiles } from "./resume";

/**
 * Claude's work, saved off the machine as it goes (docs/sessions.md, "Saved as it goes").
 *
 * Every worker mounts one EFS, the shared disk, at AUTOPILOT_SHARED_DIR (/mnt/autopilot). Each
 * ticket has a folder there, and each of its runs a folder of its own:
 *
 *     tickets/<ticket>/runs/<run id>/save.json            what the last save holds, replaced whole
 *     tickets/<ticket>/runs/<run id>/session-<n>.jsonl    Claude Code's session file, as it grows
 *     tickets/<ticket>/runs/<run id>/changes-<sha>.patch  the files Claude changed, against the base
 *
 * While Claude Code works, the runner copies what Claude Code adds to its session file every five
 * seconds, and the files Claude changed every minute; and both once more, whole, as the run
 * stops. A worker that is lost, its machine gone or out of memory, loses at most that much: the
 * ticket's next run picks the session up from the last save (resumingFrom), as it picks up a
 * session kept in the bucket (steps/resume.ts).
 *
 * save.json is written after the files it names, and replaced in one rename. It gives the
 * session's length and SHA-256 as of the save, so a copy cut off halfway leaves the save before
 * it whole. A file no save names any more is removed.
 *
 * Only the runner, as root, touches the disk. `tickets` is root's alone (0700): the agent, which
 * runs Claude Code and every command it starts, can neither read nor change any ticket's saves,
 * its own included. Nothing that holds one of the worker's credentials is saved.
 */

/** How often what Claude Code adds to its session file is saved. */
export const SESSION_EVERY_MS = 5_000;
/** How often the files Claude changed are saved. */
export const CHANGES_EVERY_MS = 60_000;
/**
 * The longest one save may take. A save takes seconds; one still going after this is a shared
 * disk that stopped answering. The run then saves no more to it, and goes on by its last good
 * save: it never waits on the disk. A deadline on a save, not on the run's work.
 */
export const SAVE_DEADLINE_MS = 5 * 60_000;

const TICKET = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,7}$/;
const SESSION_FILE = /^session-[0-9]{1,9}\.jsonl$/;
const CHANGES_FILE = /^changes-[0-9a-f]{64}\.patch$/;
const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const DAY_MS = 24 * 60 * 60_000;
/** The end of the session copied so far, checked against the file before more is added to the copy. */
const OVERLAP = 64;

/** What save.json holds: what a session kept in the bucket holds (KeptSession), and where its files are. */
export interface SharedSave {
  v: 1;
  ticket: string;
  runId: string;
  /** owner/name. */
  repo: string;
  branch: string;
  sessionId: string;
  /** The commit the session goes on from. */
  base: string;
  /** The run's folder's name: the session's paths name it. */
  folder: string;
  session: KeptFile & { file: string };
  patch: (KeptFile & { file: string }) | null;
  /** Why the run stopped (KeptSession.stop), on the save made as it stopped. */
  stop?: KeptStop;
  /** True on the save made as the run stopped: it did not lose its worker. */
  final?: true;
  /**
   * The settings the run went by (RunSkills) and the author it worked with: a run that goes on from
   * this save goes by the same, even when the bucket cannot say (resumingFrom). Checked as they are
   * read: what does not read is left out, never a reason to lose the save.
   */
  skills?: unknown;
  claude?: unknown;
  /** When it was saved, ISO 8601. */
  at: string;
}

/** The shared disk's folder, when the task mounts one: an absolute path, or null. */
export function sharedDirOf(env: Readonly<Record<string, string | undefined>>): string | null {
  const dir = env.AUTOPILOT_SHARED_DIR?.trim();
  return dir && path.isAbsolute(dir) ? path.normalize(dir) : null;
}

/** Where a run's saves go. Null for a ticket key or a run id that cannot name a folder. */
export function runFolder(shared: string, ticket: string, runId: string): string | null {
  if (!TICKET.test(ticket) || !RUN_ID.test(runId)) return null;
  return path.join(shared, "tickets", ticket, "runs", runId);
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Writes a file in one go: it appears whole or not at all. */
async function writeWhole(file: string, data: Buffer | string): Promise<void> {
  const part = path.join(path.dirname(file), `.part-${path.basename(file)}`);
  await writeFile(part, data, { mode: 0o600 });
  await rename(part, file);
}

export interface SaverPlace {
  /** The shared disk's folder (sharedDirOf). */
  shared: string;
  ticket: string;
  runId: string;
  /** owner/name. */
  repo: string;
  branch: string;
  /** The agent's copy, as Claude Code leaves it. */
  agentRepo: string;
  /** The commit the run works from. */
  base: string;
  aside: SetAside;
  sessionId: string;
  /** SESSION_EVERY_MS and CHANGES_EVERY_MS. Tests make them short. */
  sessionEveryMs?: number;
  changesEveryMs?: number;
  /** SAVE_DEADLINE_MS. Tests make it short. */
  saveDeadlineMs?: number;
  /** The settings the run goes by, and its author: SharedSave.skills and .claude. */
  skills?: RunSkills;
  claude?: { model: string; effort: string };
}

/**
 * Saves a run's work to the shared disk: from start() until end(), and once more with finish().
 * Never throws and never holds the run up: a save that fails is said in the log, once for each
 * reason, and the next one tries again. A save that does not end within SAVE_DEADLINE_MS is left
 * behind, and nothing more is saved: the last good save stays the one a later run picks up.
 */
export class Saver {
  private timer: NodeJS.Timeout | undefined;
  private work: Promise<void> = Promise.resolve();
  private pending = false;
  private made = false;
  private readonly folder: string | null;
  /** Why nothing more is saved, once something rules it out for the rest of the run. */
  private off: string | null = null;
  private readonly said = new Set<string>();
  // The session's copy: the file it is in, how much of Claude Code's file it holds, its last bytes, and its hash.
  private generation = 0;
  private copied = 0;
  private tail = Buffer.alloc(0);
  private hash: Hash = createHash("sha256");
  // The files Claude changed, as last saved, and when they were last looked at.
  private readonly index: string;
  private indexed = false;
  private changes: (KeptFile & { file: string }) | null = null;
  private changesSaved = false;
  private changesTried: number | null = null;
  private written = "";
  private named = "";

  constructor(
    private readonly kit: StepKit,
    private readonly at: SaverPlace,
  ) {
    this.folder = runFolder(at.shared, at.ticket, at.runId);
    // git's own index of the agent's copy is Claude's: staging there would change what Claude
    // sees. The saves stage in one of their own, kept between saves, so that git reads again only
    // the files that changed.
    this.index = path.join(kit.ctx.agent.home, ".autopilot-save-index");
    if (this.folder === null) this.off = "the ticket or the run has a name no folder may have";
    else if (!RUN_FOLDER.test(path.basename(kit.ctx.workDir))) this.off = "the run's folder has a name a later run cannot use";
  }

  /** Saves from now on, while Claude Code works. */
  start(): void {
    if (this.off !== null) {
      this.warn(this.off);
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.at.sessionEveryMs ?? SESSION_EVERY_MS);
    this.timer.unref?.();
  }

  /** Stops saving as Claude Code works, once a save under way is done. */
  async end(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.work;
  }

  /**
   * The save made as the run stops, after Claude Code: the session whole, and the files Claude
   * changed as they are now. `stop`: why, as the bucket keeps it (KeptSession.stop). `saved`:
   * Claude's work was saved to the branch at this commit, which the session goes on from, so no
   * changes are saved. True when the disk holds it.
   */
  async finish(options: { stop?: KeptStop; saved?: string } = {}): Promise<boolean> {
    let done = false;
    await this.queue(async () => {
      done = await this.bounded(() => this.save({ ...options, final: true }));
    });
    return done;
  }

  /** One save now, between the timed ones. True when the disk holds it. */
  async now(): Promise<boolean> {
    let done = false;
    await this.queue(async () => {
      done = await this.bounded(() => this.save({}));
    });
    return done;
  }

  /**
   * Runs `work` between two saves: none is made while it goes. For what changes the agent's copy
   * under Claude's work, as when the default branch's new commits are brought in
   * (steps/newest.ts): a save made halfway would hold neither the files from before nor those after.
   */
  async during<T>(work: () => Promise<T>): Promise<T> {
    let done: { value: T } | { error: unknown } | undefined;
    await this.queue(async () => {
      try {
        done = { value: await work() };
      } catch (error) {
        done = { error };
      }
    });
    if (done === undefined) throw new Error("The work between two saves did not run.");
    if ("error" in done) throw done.error;
    return done.value;
  }

  /**
   * The run works from another commit now, with these set-aside files: the saves that follow
   * measure Claude's changes against it, and the next one saves them anew.
   */
  moveTo(base: string, aside: SetAside): void {
    this.at.base = base;
    this.at.aside = aside;
    this.indexed = false;
    this.changesTried = null;
    this.changesSaved = false;
  }

  private tick(): void {
    // A save that takes longer than the time between two is not asked for again meanwhile.
    if (this.pending) return;
    this.pending = true;
    void this.queue(() => this.bounded(() => this.save({}))).finally(() => {
      this.pending = false;
    });
  }

  /**
   * One save, within SAVE_DEADLINE_MS. Past it, the save is left behind and saving stops for the
   * rest of the run: a save that ended late could write over a newer one.
   */
  private async bounded(save: () => Promise<boolean>): Promise<boolean> {
    if (this.off !== null) return false;
    const ms = this.at.saveDeadlineMs ?? SAVE_DEADLINE_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((done) => {
      timer = setTimeout(() => done("late"), ms);
      timer.unref?.();
    });
    const ended = await Promise.race([save().catch(() => false), late]);
    clearTimeout(timer);
    if (ended !== "late") return ended;
    this.off = `the shared disk did not answer within ${Math.max(1, Math.round(ms / 60_000))} min, so the run goes on by its last save there`;
    this.warn(this.off);
    return false;
  }

  private queue(task: () => Promise<unknown>): Promise<void> {
    this.work = this.work.then(task).then(
      () => undefined,
      () => undefined,
    );
    return this.work;
  }

  private warn(why: string): void {
    if (this.said.has(why)) return;
    this.said.add(why);
    this.kit.ctx.log.step(`Claude's work was not saved to the shared disk: ${why}`);
  }

  private holdsSecret(data: Buffer): boolean {
    return this.kit.ctx.log.knownSecrets().some((secret) => data.includes(secret));
  }

  private async save(options: { stop?: KeptStop; saved?: string; final?: boolean }): Promise<boolean> {
    if (this.off !== null || this.folder === null) return false;
    const folder = this.folder;
    const { ctx } = this.kit;
    try {
      if (!this.made) {
        const tickets = path.join(this.at.shared, "tickets");
        await mkdir(tickets, { recursive: true, mode: 0o700 });
        await chmod(tickets, 0o700);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        this.made = true;
      }
      const session = await this.copySession(folder, options.final === true);
      if (session === null) return false;
      if (options.final && this.holdsSecret((await readFile(path.join(folder, session.file))).subarray(0, session.bytes))) {
        // A credential the worker came to hold after that part of the session was copied.
        await this.drop("it holds one of the worker's credentials");
        return false;
      }
      const base = options.saved ?? this.at.base;
      const every = this.at.changesEveryMs ?? CHANGES_EVERY_MS;
      if (options.saved) {
        this.changes = null;
        this.changesSaved = true;
      } else if (options.final || this.changesTried === null || ctx.now() - this.changesTried >= every) {
        await this.saveChanges(folder, base);
      }
      // A session without the files Claude changed would be picked up on the wrong files: the
      // save before stays the last until the files are saved again.
      if (this.off !== null || !this.changesSaved) return false;
      const record: SharedSave = {
        v: 1,
        ticket: this.at.ticket,
        runId: this.at.runId,
        repo: this.at.repo,
        branch: this.at.branch,
        sessionId: this.at.sessionId,
        base,
        folder: path.basename(ctx.workDir),
        session,
        patch: this.changes,
        ...(options.stop ? { stop: options.stop } : {}),
        ...(options.final ? { final: true as const } : {}),
        ...(this.at.skills ? { skills: this.at.skills } : {}),
        ...(this.at.claude ? { claude: this.at.claude } : {}),
        at: new Date(ctx.now()).toISOString(),
      };
      const state = JSON.stringify({ ...record, at: null });
      if (state !== this.written) {
        await writeWhole(path.join(folder, "save.json"), `${JSON.stringify(record, null, 2)}\n`);
        this.written = state;
        await this.tidy(folder, record);
      }
      return true;
    } catch (error) {
      this.warn(ctx.log.clean(this.kit.describe(error)).slice(0, 300));
      return false;
    }
  }

  /**
   * Copies what Claude Code added to its session file since the last save: whole lines only while
   * it writes, everything once it is done (`whole`). Read as the agent: a link it put in place of
   * its session file leads only where it could go itself. What the copy holds, or null when there
   * is nothing to save yet.
   */
  private async copySession(folder: string, whole: boolean): Promise<(KeptFile & { file: string }) | null> {
    const { ctx } = this.kit;
    const from = this.copied - this.tail.length;
    const read = await ctx.exec("tail", ["-c", `+${from + 1}`, "--", sessionFile(ctx.agent.home, this.at.agentRepo, this.at.sessionId)], {
      cwd: "/",
      env: { PATH: ctx.path, LANG: "C.UTF-8" },
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      timeoutMs: this.kit.within(60_000),
      maxBytes: RESUME_LIMITS.sessionBytes + 1 - from,
      keep: "head",
    });
    // Claude Code writes its session file once it has something to say.
    if (read.code !== 0) return this.copiedSoFar();
    if (read.truncated || from + read.raw.length > RESUME_LIMITS.sessionBytes) {
      this.off = "Claude Code's session file is larger than a session kept may be";
      this.warn(this.off);
      return null;
    }
    if (!read.raw.subarray(0, this.tail.length).equals(this.tail)) {
      // Not the file copied so far any more: Claude Code wrote it anew. The copy starts again, in
      // a file of its own, so that the last save stays whole meanwhile.
      this.startCopyAgain();
      return this.copySession(folder, whole);
    }
    const fresh = read.raw.subarray(this.tail.length);
    const chunk = fresh.subarray(0, whole ? fresh.length : fresh.lastIndexOf(0x0a) + 1);
    if (chunk.length > 0) {
      if (this.holdsSecret(chunk)) {
        await this.drop("it holds one of the worker's credentials");
        return null;
      }
      const file = path.join(folder, `session-${this.generation}.jsonl`);
      try {
        const handle = await open(file, this.copied === 0 ? "w" : "r+", 0o600);
        try {
          // At the end of what was copied, over whatever a copy cut off before left there.
          await handle.write(chunk, 0, chunk.length, this.copied);
          await handle.truncate(this.copied + chunk.length);
        } finally {
          await handle.close();
        }
      } catch (error) {
        this.startCopyAgain();
        throw error;
      }
      this.hash.update(chunk);
      this.copied += chunk.length;
      this.tail = Buffer.from(Buffer.concat([this.tail, chunk]).subarray(-OVERLAP));
    }
    return this.copiedSoFar();
  }

  private copiedSoFar(): (KeptFile & { file: string }) | null {
    if (this.copied === 0) return null;
    return { file: `session-${this.generation}.jsonl`, bytes: this.copied, sha256: this.hash.copy().digest("hex") };
  }

  private startCopyAgain(): void {
    this.generation += 1;
    this.copied = 0;
    this.tail = Buffer.alloc(0);
    this.hash = createHash("sha256");
  }

  /** Saves the files Claude changed, as a patch against `base`, when they changed since the last save. */
  private async saveChanges(folder: string, base: string): Promise<void> {
    const { ctx } = this.kit;
    this.changesTried = ctx.now();
    this.changesSaved = false;
    if (!this.indexed) {
      // The index starts as the base commit's: the save then sees what changed since, as the pull request will.
      const started = await ctx.exec("git", ["-C", this.at.agentRepo, "read-tree", base], {
        cwd: "/",
        env: { PATH: ctx.path, HOME: ctx.agent.home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: this.index },
        uid: ctx.agent.uid,
        gid: ctx.agent.gid,
        timeoutMs: this.kit.within(2 * 60_000),
      });
      if (started.code !== 0) throw new Error("git could not start the save's own index");
      this.indexed = true;
    }
    const patch = await agentPatch(this.kit, { agentRepo: this.at.agentRepo, base, aside: this.at.aside }, { working: { index: this.index } });
    if (patch.truncated || patch.raw.length > RESUME_LIMITS.patchBytes) {
      this.warn("the files Claude changed are larger than a pull request may be");
      return;
    }
    if (this.holdsSecret(patch.raw)) {
      this.warn("the files Claude changed hold one of the worker's credentials");
      return;
    }
    if (patch.raw.length === 0) this.changes = null;
    else {
      const sum = sha256(patch.raw);
      const file = `changes-${sum}.patch`;
      if (this.changes?.file !== file) await writeWhole(path.join(folder, file), patch.raw);
      this.changes = { file, bytes: patch.raw.length, sha256: sum };
    }
    this.changesSaved = true;
  }

  /** Removes the files no save names any more. */
  private async tidy(folder: string, record: SharedSave): Promise<void> {
    const keep = [record.session.file, ...(record.patch ? [record.patch.file] : [])];
    if (keep.join("\n") === this.named) return;
    this.named = keep.join("\n");
    for (const name of await readdir(folder)) {
      if ((SESSION_FILE.test(name) || CHANGES_FILE.test(name)) && !keep.includes(name)) await rm(path.join(folder, name), { force: true });
    }
  }

  /** Nothing of this run stays on the disk, and nothing more is saved. */
  private async drop(why: string): Promise<void> {
    this.off = why;
    this.warn(why);
    if (this.folder !== null) await rm(this.folder, { recursive: true, force: true });
  }
}

/**
 * A run's last save on the shared disk, with its files, each checked against its size and
 * SHA-256, and against the ticket, repository and branch of the run that picks it up. Otherwise
 * why not, in words for the run's events.
 */
export async function readSave(
  shared: string,
  of: { ticket: string; runId: string; repo: string; branch: string },
  nowMs: number,
): Promise<{ record: SharedSave; files: KeptFiles } | string> {
  const folder = runFolder(shared, of.ticket, of.runId);
  if (folder === null) return "the ticket or the run has a name no folder may have";
  let record: unknown;
  try {
    record = JSON.parse(await readFile(path.join(folder, "save.json"), "utf8"));
  } catch {
    return "the shared disk has no save of it";
  }
  if (!isSharedSave(record)) return "its save on the shared disk is not one Autopilot wrote";
  if (record.ticket !== of.ticket || record.runId !== of.runId) return "its save on the shared disk is another run's";
  if (record.repo !== of.repo || record.branch !== of.branch) return "its save on the shared disk is of another repository or branch";
  if (nowMs - Date.parse(record.at) > RESUME_LIMITS.days * DAY_MS) return `its save on the shared disk is more than ${RESUME_LIMITS.days} days old`;
  const load = async (file: KeptFile & { file: string }): Promise<Buffer | null> => {
    try {
      // The session's copy may have grown past the save: what the save gives is what counts.
      const data = (await readFile(path.join(folder, file.file))).subarray(0, file.bytes);
      return data.length === file.bytes && sha256(data) === file.sha256 ? Buffer.from(data) : null;
    } catch {
      return null;
    }
  };
  const session = await load(record.session);
  if (!session) return "Claude Code's session file on the shared disk is not as it was saved";
  const patch = record.patch ? await load(record.patch) : null;
  if (record.patch && !patch) return "the files Claude had changed, on the shared disk, are not as they were saved";
  return { record, files: { session, patch } };
}

/**
 * The session a run picks up from a save on the shared disk. A save not made as its run stopped
 * is the last of a run whose worker was lost.
 */
export function resumingFrom(record: SharedSave, shared: SharedResume): Resuming {
  const skills = record.skills === undefined ? undefined : readRunSkills(record.skills);
  // The model it went by, by its id: one added in Settings, Models too.
  const claude = isRecord(record.claude) && isModelId(record.claude.model) && isClaudeEffort(record.claude.effort)
    ? { model: record.claude.model, effort: record.claude.effort }
    : undefined;
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    base: record.base,
    folder: record.folder,
    session: { bytes: record.session.bytes, sha256: record.session.sha256 },
    patch: record.patch ? { bytes: record.patch.bytes, sha256: record.patch.sha256 } : null,
    ...(record.final ? (record.stop ? { stop: record.stop } : {}) : { stop: "lost" as const }),
    ...(shared.answered ? { answered: shared.answered } : {}),
    ...(skills ? { skills } : {}),
    ...(claude ? { claude } : {}),
    at: record.at,
  };
}

/** Whether a save is the one its run made as it stopped, holding just what the bucket keeps of it: nothing to download then. */
export function holdsKept(record: SharedSave, resume: ResumePoint): boolean {
  const same = (a: KeptFile | null, b: KeptFile | null) =>
    a === null || b === null ? a === b : a.bytes === b.bytes && a.sha256 === b.sha256;
  return (
    record.final === true &&
    record.runId === resume.runId &&
    record.sessionId === resume.sessionId &&
    record.base === resume.base &&
    record.folder === resume.folder &&
    same(record.session, resume.session) &&
    same(record.patch, resume.patch)
  );
}

function isSavedFile(value: unknown, name: RegExp, limit: number): value is KeptFile & { file: string } {
  if (typeof value !== "object" || value === null) return false;
  const { bytes, sha256: sum, file } = value as Record<string, unknown>;
  return (
    typeof bytes === "number" &&
    Number.isInteger(bytes) &&
    bytes > 0 &&
    bytes <= limit &&
    typeof sum === "string" &&
    /^[0-9a-f]{64}$/.test(sum) &&
    typeof file === "string" &&
    name.test(file)
  );
}

function isSharedSave(value: unknown): value is SharedSave {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    typeof v.ticket === "string" &&
    typeof v.runId === "string" &&
    typeof v.repo === "string" &&
    typeof v.branch === "string" &&
    typeof v.sessionId === "string" &&
    SESSION_ID.test(v.sessionId) &&
    typeof v.base === "string" &&
    COMMIT.test(v.base) &&
    typeof v.folder === "string" &&
    RUN_FOLDER.test(v.folder) &&
    isSavedFile(v.session, SESSION_FILE, RESUME_LIMITS.sessionBytes) &&
    (v.patch === null || isSavedFile(v.patch, CHANGES_FILE, RESUME_LIMITS.patchBytes)) &&
    (v.stop === undefined || KEPT_STOPS.includes(v.stop as KeptStop)) &&
    (v.final === undefined || v.final === true) &&
    typeof v.at === "string" &&
    !Number.isNaN(Date.parse(v.at))
  );
}

/** The most a run's packed folder may weigh to go to the bucket, as the control function allows. A heavier one stays, for the 28-day sweep. */
export const ARCHIVE_MAX_BYTES = 200_000_000;
const ARCHIVE_TYPE = "application/gzip";
/** One upload's or packing's longest wait. */
const ARCHIVE_STEP_MS = 2 * 60_000;

export interface TidyPlace {
  /** The shared disk's folder (sharedDirOf). */
  shared: string;
  ticket: string;
  runId: string;
  /** The run's work is done (a pull request, or nothing to change): no run picks its own folder up. */
  done: boolean;
  exec: Exec;
  /** PATH for tar. */
  path: string;
  /** An address to upload one run's packed folder to, for exactly `bytes` (POST /runs/archive). Null when there is none. */
  archiveUrl(runId: string, bytes: number): Promise<string | null>;
  put?: Put;
  nowMs: number;
}

/**
 * The shared disk, tidied as a run ends (docs/sessions.md, "Saved as it goes"). A run's folder is
 * needed only while a run may pick it up, and only the ticket's newest run is ever picked up
 * (resumableRun in the control function). So:
 *
 * - the folders of the ticket's earlier runs go, and the run's own once its work is done. Each is
 *   packed and uploaded to the bucket first (transcripts/archive/<ticket>/<run>.tar.gz, kept 30
 *   days as every transcript is), then removed. One that cannot be uploaded stays. The run's own
 *   is only packed and uploaded here: it is removed once its result is reported (removeOwn), as a
 *   run whose result never reaches the ticket is started again and picks it up.
 * - a folder of any ticket's whose last save is more than RESUME_LIMITS.days old is removed: no run
 *   picks it up any more.
 *
 * It runs before the run's result, since after it the run's token opens nothing. Never throws: what
 * is left is the next run's to tidy. Gives a line for the log for each folder.
 */
export async function tidyShared(at: TidyPlace): Promise<{ said: string[]; ownArchived: boolean }> {
  const said: string[] = [];
  let ownArchived = false;
  if (!TICKET.test(at.ticket) || !RUN_ID.test(at.runId)) return { said, ownArchived };
  const runs = path.join(at.shared, "tickets", at.ticket, "runs");
  for (const name of await namesIn(runs)) {
    if (!RUN_ID.test(name) || (name === at.runId && !at.done)) continue;
    const own = name === at.runId;
    const archived = await archiveRun(at, runs, name, !own);
    said.push(archived.line);
    if (own) ownArchived = archived.ok;
  }
  said.push(...(await sweepOld(at.shared, at.nowMs)));
  return { said, ownArchived };
}

/**
 * The run's own folder, archived by tidyShared, removed once its result is reported, with the
 * ticket's folders it leaves empty. Never throws.
 */
export async function removeOwn(at: Pick<TidyPlace, "shared" | "ticket" | "runId">): Promise<string> {
  const folder = runFolder(at.shared, at.ticket, at.runId);
  if (folder === null) return `run ${at.runId} stays on the disk: its folder has no name a run may have`;
  try {
    await rm(folder, { recursive: true, force: true });
    const runs = path.dirname(folder);
    await rmdir(runs)
      .then(() => rmdir(path.dirname(runs)))
      .catch(() => undefined);
    return `run ${at.runId} removed, its result reported`;
  } catch (error) {
    return `run ${at.runId} stays on the disk: ${error instanceof Error ? error.message.slice(0, 200) : "it could not be removed"}`;
  }
}

/** The names in a folder; none when it cannot be read. */
async function namesIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort();
  } catch {
    return [];
  }
}

async function archiveRun(at: TidyPlace, runs: string, name: string, remove: boolean): Promise<{ ok: boolean; line: string }> {
  const left = (why: string) => ({ ok: false, line: `run ${name} stays on the disk: ${why}` });
  let scratch: string | null = null;
  try {
    // Packed on the worker's own disk, in a folder only root can open.
    scratch = await mkdtemp(path.join(os.tmpdir(), "autopilot-archive-"));
    const packed = path.join(scratch, `${name}.tar.gz`);
    const tar = await at.exec("tar", ["-czf", packed, "-C", runs, name], {
      env: { PATH: at.path },
      timeoutMs: ARCHIVE_STEP_MS,
    });
    if (tar.code !== 0) return left(`it could not be packed (${tar.stderr.trim().slice(0, 200) || `exit ${tar.code}`})`);
    const bytes = (await stat(packed)).size;
    if (bytes > ARCHIVE_MAX_BYTES) return left(`${bytes} bytes packed, more than the bucket takes`);
    const url = await at.archiveUrl(name, bytes);
    if (url === null) return left("the control function gave no address to upload it to");
    const answer = await (at.put ?? fetch)(url, {
      method: "PUT",
      headers: { "content-type": ARCHIVE_TYPE, "content-length": String(bytes) },
      body: await readFile(packed),
      signal: AbortSignal.timeout(ARCHIVE_STEP_MS),
    });
    if (!answer.ok) return left(`S3 answered ${answer.status}`);
    if (!remove) return { ok: true, line: `run ${name} archived to the bucket (${bytes} bytes), kept until its result is reported` };
    await rm(path.join(runs, name), { recursive: true, force: true });
    return { ok: true, line: `run ${name} archived to the bucket (${bytes} bytes) and removed` };
  } catch (error) {
    return left(error instanceof Error ? error.message.slice(0, 200) : "it could not be archived");
  } finally {
    if (scratch !== null) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes every run folder whose last save is past picking up, and the ticket folders that leaves empty. */
async function sweepOld(shared: string, nowMs: number): Promise<string[]> {
  const said: string[] = [];
  const tickets = path.join(shared, "tickets");
  for (const ticket of await namesIn(tickets)) {
    if (!TICKET.test(ticket)) continue;
    const runs = path.join(tickets, ticket, "runs");
    for (const name of await namesIn(runs)) {
      if (!RUN_ID.test(name)) continue;
      const last = await lastSaved(path.join(runs, name));
      if (last === null || nowMs - last <= RESUME_LIMITS.days * DAY_MS) continue;
      try {
        await rm(path.join(runs, name), { recursive: true, force: true });
        said.push(`run ${name} of ${ticket} removed: last saved ${new Date(last).toISOString().slice(0, 10)}`);
      } catch {
        // The next run's sweep tries again.
      }
    }
    // Only when empty: rmdir refuses a folder that holds anything.
    await rmdir(runs)
      .then(() => rmdir(path.join(tickets, ticket)))
      .catch(() => undefined);
  }
  return said;
}

/** When a run folder was last saved to: its save's time, or else the folder's own. Null when neither can be read. */
async function lastSaved(folder: string): Promise<number | null> {
  try {
    const record: unknown = JSON.parse(await readFile(path.join(folder, "save.json"), "utf8"));
    const at = isRecord(record) && typeof record.at === "string" ? Date.parse(record.at) : Number.NaN;
    if (Number.isFinite(at)) return at;
  } catch {
    // No save, or not one Autopilot wrote: the folder's own time tells.
  }
  try {
    return (await stat(folder)).mtimeMs;
  } catch {
    return null;
  }
}
