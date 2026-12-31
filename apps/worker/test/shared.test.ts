import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRunSkills, type ResumePoint } from "@autopilot/core";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { StepKit } from "../src/steps/kit";
import { sessionFile } from "../src/steps/resume";
import {
  Saver,
  holdsKept,
  readSave,
  resumingFrom,
  runFolder,
  sharedDirOf,
  tidyShared,
  removeOwn,
  type SharedSave,
  type TidyPlace,
} from "../src/steps/shared";

/**
 * Claude's work, saved to the shared disk as it goes (steps/shared.ts): what a save holds, and
 * what a run that picks it up accepts.
 */

const SESSION = "0f1e2d3c-4b5a-4968-8776-655443322110";
const RUN = "0a1b2c3d4e5f";
const TICKET = "ENG-42";
const REPO = "acme/app";
const BRANCH = "autopilot/eng-42-manifest";
const SECRET = "sk-ant-oat01-a-token-the-worker-holds";

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Until `ready` holds, for at most 10 s: a machine running the whole suite at once is slow. */
async function waitFor(ready: () => boolean, ms = 10_000): Promise<void> {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(20)) {
    try {
      if (ready()) return;
    } catch {
      // Not there yet.
    }
  }
  throw new Error("waited 10 s for the save");
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

let root: string;
let shared: string;
let repo: string;
let home: string;
let base: string;
let log: RunLog;
let now: number;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "autopilot-shared-"));
  shared = path.join(root, "shared");
  home = path.join(root, "home");
  repo = path.join(root, "work", "agent", "repo");
  mkdirSync(shared);
  mkdirSync(home);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  writeFileSync(path.join(repo, "README.md"), "# Web\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "--message", "First");
  base = git(repo, "rev-parse", "HEAD");
  log = new RunLog(Date.now, () => undefined);
  log.addSecret(SECRET);
  now = Date.parse("2026-12-10T12:00:00.000Z");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The little of a run a saver uses. */
function kit(): StepKit {
  return {
    ctx: {
      exec,
      log,
      path: process.env.PATH ?? "",
      workDir: path.join(root, "work"),
      agent: { home, uid: undefined, gid: undefined },
      now: () => now,
    },
    within: (ms: number) => ms,
    describe: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    stopUser: async () => undefined,
  } as unknown as StepKit;
}

const claudeFile = () => sessionFile(home, repo, SESSION);
function claudeWrites(text: string, again = false) {
  mkdirSync(path.dirname(claudeFile()), { recursive: true });
  writeFileSync(claudeFile(), text, { flag: again ? "w" : "a" });
}

function saver(change: Partial<ConstructorParameters<typeof Saver>[1]> = {}) {
  return new Saver(kit(), {
    shared,
    ticket: TICKET,
    runId: RUN,
    repo: REPO,
    branch: BRANCH,
    agentRepo: repo,
    base,
    aside: { names: new Set(), entries: Buffer.alloc(0) },
    sessionId: SESSION,
    sessionEveryMs: 20,
    changesEveryMs: 60_000,
    ...change,
  });
}

const folder = () => runFolder(shared, TICKET, RUN)!;
const saved = (): SharedSave => JSON.parse(readFileSync(path.join(folder(), "save.json"), "utf8"));

describe("saving Claude's work to the shared disk", () => {
  it("copies the session as Claude Code writes it, whole lines only, with the files it changed", async () => {
    const s = saver();
    s.start();
    // Nothing to save before Claude Code says something.
    await waitFor(() => existsSync(path.join(shared, "tickets")));
    await sleep(60);
    expect(existsSync(path.join(folder(), "save.json"))).toBe(false);

    claudeWrites('{"type":"user"}\n{"type":"assistant","part');
    writeFileSync(path.join(repo, "README.md"), "# Web, changed\n");
    writeFileSync(path.join(repo, "new.txt"), "new\n");
    await waitFor(() => existsSync(path.join(folder(), "save.json")));
    let record = saved();
    expect(record).toMatchObject({ v: 1, ticket: TICKET, runId: RUN, repo: REPO, branch: BRANCH, sessionId: SESSION, base, folder: "work" });
    expect(record.final).toBeUndefined();
    // The line Claude Code is still writing waits for the next save.
    expect(record.session).toEqual({ file: "session-0.jsonl", bytes: 16, sha256: sha('{"type":"user"}\n') });
    const patch = readFileSync(path.join(folder(), record.patch!.file), "utf8");
    expect(patch).toContain("+++ b/README.md");
    expect(patch).toContain("+++ b/new.txt");
    // Claude's own index is untouched: the saves stage in one of their own.
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("new.txt");

    claudeWrites('":1}\n');
    const whole = '{"type":"user"}\n{"type":"assistant","part":1}\n';
    await waitFor(() => saved().session.bytes === whole.length);
    record = saved();
    expect(record.session).toEqual({ file: "session-0.jsonl", bytes: whole.length, sha256: sha(whole) });
    await s.end();

    // Root's alone, and only what the save names.
    expect(statSync(path.join(shared, "tickets")).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(folder(), "save.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder()).sort()).toEqual([record.patch!.file, "save.json", "session-0.jsonl"].sort());
  });

  it("saves once more as the run stops: the session whole, the files as they are, and why it stopped", async () => {
    const s = saver();
    claudeWrites('{"type":"user"}\n{"type":"result"}');
    writeFileSync(path.join(repo, "README.md"), "# Web, changed\n");
    expect(await s.finish({ stop: "quiet" })).toBe(true);
    const record = saved();
    expect(record).toMatchObject({ final: true, stop: "quiet", base });
    expect(record.session.bytes).toBe(readFileSync(claudeFile()).length);

    // Saved to the branch as it stopped: the session goes on from that commit, with no changes to put back.
    git(repo, "commit", "--quiet", "--all", "--message", "Work in progress");
    const wip = git(repo, "rev-parse", "HEAD");
    expect(await s.finish({ stop: "ended", saved: wip })).toBe(true);
    expect(saved()).toMatchObject({ final: true, stop: "ended", base: wip, patch: null });
    expect(readdirSync(folder()).sort()).toEqual(["save.json", "session-0.jsonl"]);
  });

  it("never saves the read-only copies of other repositories, nor the tickets' files, which sit beside the agent's folder", async () => {
    // As the runner leaves them (context.ts): the runner's folder, beside the agent's own.
    const others = path.join(root, "work", "others", "backend", "main");
    mkdirSync(path.join(others, "src"), { recursive: true });
    writeFileSync(path.join(others, "src", "members.ts"), "OTHER-REPOSITORY-CODE\n");
    // And the tickets' pictures and files beside them (ticket-files.ts), an archive unpacked.
    const tickets = path.join(root, "work", "others", "tickets", "ENG-42", "design-concept");
    mkdirSync(tickets, { recursive: true });
    writeFileSync(path.join(tickets, "index.html"), "TICKET-FILE-CONTENT\n");
    const s = saver();
    claudeWrites('{"type":"user"}\n');
    writeFileSync(path.join(repo, "README.md"), "# Web, changed\n");
    expect(await s.finish({ stop: "ended" })).toBe(true);
    const record = saved();
    const kept = readdirSync(folder()).map((name) => readFileSync(path.join(folder(), name), "utf8")).join("\n");
    expect(kept).toContain("# Web, changed");
    expect(kept).not.toContain("OTHER-REPOSITORY-CODE");
    expect(kept).not.toContain("TICKET-FILE-CONTENT");
    expect(kept).not.toContain("others/");
    expect(readdirSync(folder()).sort()).toEqual([record.patch!.file, "save.json", "session-0.jsonl"].sort());
  });

  it("starts the copy again, in a file of its own, when Claude Code writes its session anew", async () => {
    const s = saver();
    claudeWrites('{"type":"user","n":1}\n');
    expect(await s.finish()).toBe(true);
    claudeWrites('{"type":"summary"}\n', true);
    expect(await s.finish()).toBe(true);
    const record = saved();
    expect(record.session).toEqual({ file: "session-1.jsonl", bytes: 19, sha256: sha('{"type":"summary"}\n') });
    expect(readdirSync(folder()).sort()).toEqual(["save.json", "session-1.jsonl"]);
  });

  it("keeps nothing of a run whose session holds one of the worker's credentials", async () => {
    const s = saver();
    claudeWrites('{"type":"user"}\n');
    expect(await s.finish()).toBe(true);
    claudeWrites(`{"type":"tool_result","content":"${SECRET}"}\n`);
    expect(await s.finish()).toBe(false);
    expect(readdirSync(path.join(shared, "tickets", TICKET, "runs"))).toEqual([]);
    expect(log.tail(5_000)).toContain("Claude's work was not saved to the shared disk: it holds one of the worker's credentials");
    // Nor afterwards.
    expect(await s.finish()).toBe(false);
  });

  it("keeps the last save when the files Claude changed cannot be saved, rather than a session without them", async () => {
    const s = saver();
    claudeWrites('{"type":"user"}\n');
    expect(await s.finish()).toBe(true);
    const before = saved();
    writeFileSync(path.join(repo, "notes.txt"), `token ${SECRET}\n`);
    claudeWrites('{"type":"assistant"}\n');
    expect(await s.finish()).toBe(false);
    expect(saved()).toEqual(before);
    expect(log.tail(5_000)).toContain("the files Claude changed hold one of the worker's credentials");
  });

  it("never waits on a shared disk that stopped answering: it saves no more, and the last save stays", async () => {
    const s = saver();
    claudeWrites('{"type":"user"}\n');
    expect(await s.finish()).toBe(true);
    const before = saved();
    // From now on a save has 30 ms: the place is the saver's own.
    (s as unknown as { at: { saveDeadlineMs: number } }).at.saveDeadlineMs = 30;
    // The disk stops answering: the next save never ends.
    let stuck = 0;
    (s as unknown as { save: () => Promise<boolean> }).save = () => {
      stuck += 1;
      return new Promise(() => undefined);
    };
    s.start();
    await sleep(100);
    // The run's end is not held up, and the save made as it stops is not tried on that disk.
    await s.end();
    expect(await s.finish({ stop: "quiet" })).toBe(false);
    expect(stuck).toBe(1);
    expect(saved()).toEqual(before);
    expect(log.tail(5_000)).toContain("the shared disk did not answer within 1 min, so the run goes on by its last save there");
  });

  it("saves nothing for a run whose ticket or id cannot name a folder, and says so once", async () => {
    const s = saver({ runId: "../../etc" });
    claudeWrites('{"type":"user"}\n');
    s.start();
    await sleep(60);
    expect(await s.finish()).toBe(false);
    await s.end();
    expect(readdirSync(shared)).toEqual([]);
    expect(log.tail(5_000).match(/a name no folder may have/g)).toHaveLength(1);
  });
});

describe("picking up a save from the shared disk", () => {
  const of = { ticket: TICKET, runId: RUN, repo: REPO, branch: BRANCH };

  async function aSave(stop?: "quiet"): Promise<SharedSave> {
    claudeWrites('{"type":"user"}\n{"type":"assistant"}\n');
    writeFileSync(path.join(repo, "README.md"), "# Web, changed\n");
    const s = saver();
    if (stop) await s.finish({ stop });
    else {
      s.start();
      await waitFor(() => existsSync(path.join(folder(), "save.json")));
      await s.end();
    }
    return saved();
  }

  it("gives the session and the files, as saved, and reads a run that lost its worker as lost", async () => {
    const record = await aSave();
    // The copy grew past the save as the worker was lost: what the save gives is what counts.
    writeFileSync(path.join(folder(), record.session.file), '{"type":"tool_use","cut off', { flag: "a" });
    const read = await readSave(shared, of, now);
    if (typeof read === "string") throw new Error(read);
    expect(read.files.session.toString()).toBe('{"type":"user"}\n{"type":"assistant"}\n');
    expect(read.files.patch?.toString()).toContain("+# Web, changed");
    const resuming = resumingFrom(read.record, { runId: RUN });
    expect(resuming).toEqual({
      runId: RUN,
      sessionId: SESSION,
      base,
      folder: "work",
      session: { bytes: record.session.bytes, sha256: record.session.sha256 },
      patch: { bytes: record.patch!.bytes, sha256: record.patch!.sha256 },
      stop: "lost",
      // When it was last saved: the run's page says the session goes on from then.
      at: record.at,
    });
  });

  it("takes a run's last save as what the bucket keeps of it, when it is just that", async () => {
    const record = await aSave("quiet");
    const resume: ResumePoint = {
      runId: RUN,
      sessionId: SESSION,
      base,
      folder: "work",
      stop: "quiet",
      session: { bytes: record.session.bytes, sha256: record.session.sha256, url: "https://bucket.s3.amazonaws.com/s" },
      patch: { bytes: record.patch!.bytes, sha256: record.patch!.sha256, url: "https://bucket.s3.amazonaws.com/p" },
    };
    expect(holdsKept(record, resume)).toBe(true);
    expect(resumingFrom(record, { runId: RUN }).stop).toBe("quiet");
    expect(holdsKept(record, { ...resume, patch: null })).toBe(false);
    expect(holdsKept(record, { ...resume, session: { ...resume.session, sha256: "0".repeat(64) } })).toBe(false);
    expect(holdsKept({ ...record, final: undefined }, resume)).toBe(false);
  });

  it("gives the settings and the author its run went by, and leaves out what does not read, never the save", async () => {
    const record = await aSave("quiet");
    const skills = { ...defaultRunSkills(), invariants: "docs/invariants.md" };
    const claude = { model: "claude-sonnet-5-5", effort: "high" };
    expect(resumingFrom({ ...record, skills, claude }, { runId: RUN })).toMatchObject({ skills, claude });
    const unread = resumingFrom({ ...record, skills: { off: "all" }, claude: { model: "--model", effort: "high" } }, { runId: RUN });
    expect(unread.skills).toBeUndefined();
    expect(unread.claude).toBeUndefined();
    expect(unread.sessionId).toBe(SESSION);
  });

  it("refuses a save that is not as it was saved, is another's, or is old", async () => {
    await aSave();
    expect(await readSave(shared, { ...of, branch: "autopilot/eng-42-other" }, now)).toBe(
      "its save on the shared disk is of another repository or branch",
    );
    expect(await readSave(shared, { ...of, runId: "ffffffffffff" }, now)).toBe("the shared disk has no save of it");
    expect(await readSave(shared, { ...of, runId: "../x" }, now)).toBe("the ticket or the run has a name no folder may have");
    expect(await readSave(shared, of, now + 29 * 24 * 60 * 60_000)).toBe("its save on the shared disk is more than 28 days old");
    const record = saved();
    writeFileSync(path.join(folder(), record.session.file), '{"type":"user"}\n{"type":"assistanT"}\n');
    expect(await readSave(shared, of, now)).toBe("Claude Code's session file on the shared disk is not as it was saved");
    writeFileSync(path.join(folder(), "save.json"), JSON.stringify({ ...record, session: { ...record.session, file: "../../x" } }));
    expect(await readSave(shared, of, now)).toBe("its save on the shared disk is not one Autopilot wrote");
  });
});

describe("the shared disk's folder", () => {
  it("is AUTOPILOT_SHARED_DIR, when it is an absolute path", () => {
    expect(sharedDirOf({ AUTOPILOT_SHARED_DIR: "/mnt/autopilot" })).toBe("/mnt/autopilot");
    expect(sharedDirOf({ AUTOPILOT_SHARED_DIR: " /mnt/autopilot/ " })).toBe("/mnt/autopilot/");
    expect(sharedDirOf({ AUTOPILOT_SHARED_DIR: "mnt" })).toBeNull();
    expect(sharedDirOf({})).toBeNull();
  });

  it("has a folder for each ticket's run, named by both", () => {
    expect(runFolder("/mnt/autopilot", "ENG-42", RUN)).toBe(`/mnt/autopilot/tickets/ENG-42/runs/${RUN}`);
    expect(runFolder("/mnt/autopilot", "eng-42", RUN)).toBeNull();
    expect(runFolder("/mnt/autopilot", "ENG-42", "run12345")).toBeNull();
  });
});

describe("tidying the shared disk as a run ends", () => {
  const EARLIER = "1a2b3c4d5e6f";
  const OTHER = "2b3c4d5e6f70";
  const DAY = 24 * 60 * 60_000;
  /** A run folder as a save leaves it, saved `daysAgo` days before now. */
  function folderOf(ticket: string, runId: string, daysAgo: number) {
    const folder = runFolder(shared, ticket, runId)!;
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "session-0.jsonl"), `{"type":"user","run":"${runId}"}\n`);
    writeFileSync(path.join(folder, "save.json"), JSON.stringify({ v: 1, ticket, runId, at: new Date(now - daysAgo * DAY).toISOString() }));
    return folder;
  }
  function place(change: Partial<TidyPlace> = {}) {
    const asked: string[] = [];
    const uploads: { url: string; type: string; bytes: number; files: string[] }[] = [];
    const at: TidyPlace = {
      shared,
      ticket: TICKET,
      runId: RUN,
      done: false,
      exec,
      path: process.env.PATH ?? "",
      archiveUrl: async (runId, bytes) => {
        asked.push(`${runId} ${bytes}`);
        return `https://bucket.s3.amazonaws.com/transcripts/archive/${TICKET}/${runId}.tar.gz?signed`;
      },
      put: async (url, init) => {
        // What was packed: unpacked again, to list its files.
        const back = mkdtempSync(path.join(root, "unpacked-"));
        writeFileSync(path.join(back, "packed.tar.gz"), init.body);
        execFileSync("tar", ["-xzf", "packed.tar.gz"], { cwd: back });
        const files = execFileSync("find", [".", "-type", "f", "!", "-name", "packed.tar.gz"], { cwd: back, encoding: "utf8" })
          .trim()
          .split("\n")
          .sort();
        uploads.push({ url, type: init.headers["content-type"]!, bytes: Number(init.headers["content-length"]), files });
        return { ok: true, status: 200 };
      },
      nowMs: now,
      ...change,
    };
    return { at, asked, uploads };
  }

  it("archives the ticket's earlier runs and keeps its own, which the next run may pick up", async () => {
    folderOf(TICKET, EARLIER, 3);
    const own = folderOf(TICKET, RUN, 0);
    const other = folderOf("ENG-7", OTHER, 3);
    const { at, asked, uploads } = place();
    const { said } = await tidyShared(at);
    expect(uploads).toEqual([
      {
        url: `https://bucket.s3.amazonaws.com/transcripts/archive/${TICKET}/${EARLIER}.tar.gz?signed`,
        type: "application/gzip",
        bytes: expect.any(Number),
        files: [`./${EARLIER}/save.json`, `./${EARLIER}/session-0.jsonl`],
      },
    ]);
    expect(asked).toEqual([`${EARLIER} ${uploads[0]!.bytes}`]);
    expect(said).toEqual([`run ${EARLIER} archived to the bucket (${uploads[0]!.bytes} bytes) and removed`]);
    expect(existsSync(runFolder(shared, TICKET, EARLIER)!)).toBe(false);
    // Its own folder, and another ticket's, stay.
    expect(existsSync(own)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("archives its own folder too once its work is done, and removes it only once its result is reported", async () => {
    const own = folderOf(TICKET, RUN, 0);
    const { at, uploads } = place({ done: true });
    expect(await tidyShared(at)).toEqual({
      said: [`run ${RUN} archived to the bucket (${uploads[0]?.bytes} bytes), kept until its result is reported`],
      ownArchived: true,
    });
    expect(uploads.map((upload) => upload.files)).toEqual([[`./${RUN}/save.json`, `./${RUN}/session-0.jsonl`]]);
    // Until its result is reported, a run started again in its place may still pick it up.
    expect(existsSync(own)).toBe(true);
    expect(await removeOwn(at)).toBe(`run ${RUN} removed, its result reported`);
    // Nothing of the ticket is left, its folder included.
    expect(readdirSync(path.join(shared, "tickets"))).toEqual([]);
  });

  it("keeps a folder it could not upload, and removes any ticket's that is past picking up", async () => {
    const earlier = folderOf(TICKET, EARLIER, 2);
    const stale = folderOf("ENG-7", OTHER, 29);
    const recent = folderOf("ENG-8", "3c4d5e6f7081", 27);
    const refused = place({ put: async () => ({ ok: false, status: 403 }) });
    expect((await tidyShared(refused.at)).said).toEqual([
      `run ${EARLIER} stays on the disk: S3 answered 403`,
      `run ${OTHER} of ENG-7 removed: last saved 2026-11-11`,
    ]);
    expect(existsSync(earlier)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    // The ticket it emptied goes with it; one 27 days old stays.
    expect(existsSync(path.join(shared, "tickets", "ENG-7"))).toBe(false);
    expect(existsSync(recent)).toBe(true);

    // No address: it stays too.
    const none = place({ archiveUrl: async () => null });
    expect((await tidyShared(none.at)).said).toEqual([`run ${EARLIER} stays on the disk: the control function gave no address to upload it to`]);
    expect(existsSync(earlier)).toBe(true);
  });

  it("never fails, and touches nothing it cannot name", async () => {
    // No tickets folder at all.
    expect((await tidyShared(place().at)).said).toEqual([]);
    // A name that is not a run's, and a ticket key that is not one, are left alone.
    const odd = path.join(shared, "tickets", TICKET, "runs", "not-a-run");
    mkdirSync(odd, { recursive: true });
    const notTicket = path.join(shared, "tickets", "lost+found");
    mkdirSync(notTicket, { recursive: true });
    expect((await tidyShared(place({ done: true }).at)).said).toEqual([]);
    expect(existsSync(odd)).toBe(true);
    expect(existsSync(notTicket)).toBe(true);
    expect((await tidyShared(place({ ticket: "../etc" }).at)).said).toEqual([]);
  });
});
