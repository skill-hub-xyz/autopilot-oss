import { createHash } from "node:crypto";
import path from "node:path";
import { RESUME_LIMITS, RUN_FOLDER, type KeptFile, type KeptSession, type KeptStop, type ResumePoint, type Resuming, type RunSkills } from "@autopilot/core";
import type { ResumePort } from "../control";
import type { Put } from "../events/transcript";
import type { ExecOptions } from "../exec";
import { pushBranch } from "./branch";
import { agentPatch, collectAndCommit, type SetAside } from "./commit";
import type { StepKit } from "./kit";

/**
 * Keeping a Claude Code session, and picking it back up (docs/sessions.md, core's resume.ts).
 *
 * A coding run is a session with its own id, and Claude Code keeps the session's file under the
 * agent's home. When the run stops with Claude's questions, it keeps two things before it
 * reports: that file, and the files Claude had changed, as a patch against the run's base. The
 * ticket's next run picks them up: it works in a folder of the same name, on the same base, puts
 * the files and the session back, and Claude Code goes on with the same conversation.
 *
 * Everything the agent left is read as the agent: a link it put in place of its session file
 * leads only where the agent could go itself. Neither file leaves the container when it holds
 * one of the worker's credentials. Neither is changed on the way: Claude Code takes back the
 * conversation it wrote, byte for byte.
 */

/** Where Claude Code keeps a session's file: under its home, in a folder named after the session's working folder. */
export function sessionFile(home: string, cwd: string, sessionId: string): string {
  return path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const kept = (data: Buffer): KeptFile => ({ bytes: data.length, sha256: sha256(data) });

/** Downloads one kept file, at most `most` bytes. Tests replace it. */
export type GetKept = (url: string, most: number, signal: AbortSignal) => Promise<Buffer>;

const defaultPut: Put = (url, init) => fetch(url, init);

const defaultGet: GetKept = async (url, most, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`S3 answered ${response.status}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > most) throw new Error("the file is larger than was kept");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

export interface KeepPlace {
  /** The agent's copy, as Claude Code left it. */
  agentRepo: string;
  /** The commit the session goes on from: the run's base, or the commit Claude's work was saved to. */
  base: string;
  aside: SetAside;
  sessionId: string;
  control: Partial<ResumePort>;
  put?: Put;
  /** True when Claude's work was saved to the branch at `base` (saveWork): no patch is kept then. */
  saved?: boolean;
  /** Why the run stopped, when not with Claude's questions (KeptSession.stop). */
  stop?: KeptStop;
  /** The skills the run went by (KeptSession.skills): the run that picks it up goes by the same. */
  skills?: RunSkills;
}

/** Where saveWork commits and pushes. */
export interface SavePlace {
  /** The runner's clone. */
  trusted: string;
  /** The agent's copy, as Claude Code left it. */
  agentRepo: string;
  /** The commit the run worked from. */
  base: string;
  aside: SetAside;
  repo: { name: string; cloneUrl: string };
  branch: string;
  /** True when the runner's clone is on the branch already: the run built on work saved there before. */
  onBranch: boolean;
  author: { name: string; email: string };
  message: string;
  /** A token that can push, asked for only when there is something to push. */
  token(): Promise<string>;
}

/**
 * Saves Claude's work so far to the run's branch, as the run pauses with Claude's questions: one
 * commit, made and checked as the pull request's is (steps/commit.ts), and pushed on top of the
 * branch as the run found it (steps/branch.ts). The ticket's next run starts from it, so nothing
 * Claude did is lost however long the answer takes. Never throws: the commit, or null when there
 * was nothing to save or it could not be saved, which the log says. The session keeps the files
 * as a patch then, as before.
 */
export async function saveWork(kit: StepKit, at: SavePlace): Promise<string | null> {
  const { log } = kit.ctx;
  try {
    if (!at.onBranch) {
      await kit.git(at.trusted, ["checkout", "--quiet", "-b", at.branch], { what: "Making the branch for Claude's work so far" });
    }
    const change = await collectAndCommit(kit, {
      trusted: at.trusted,
      agentRepo: at.agentRepo,
      base: at.base,
      aside: at.aside,
      repoName: at.repo.name,
      author: at.author,
      message: at.message,
    });
    if (change.kind !== "committed") {
      log.step("Nothing to save to the branch: Claude has changed no files yet");
      return null;
    }
    const token = await at.token();
    await pushBranch(kit, {
      trusted: at.trusted,
      cloneUrl: at.repo.cloneUrl,
      branch: at.branch,
      token,
      after: at.onBranch ? at.base : null,
    });
    log.step(`Saved Claude's work so far to ${at.branch} at ${change.commit.slice(0, 12)}`);
    return change.commit;
  } catch (error) {
    log.step(`Claude's work was not saved to the branch: ${log.clean(kit.describe(error)).slice(0, 300)}`);
    return null;
  }
}

/**
 * Keeps the session of a run that stops with Claude's questions, at its time limit, or because
 * Claude Code ended early. Never throws: a run that cannot keep its session ends as it would
 * have, and the ticket's next run starts afresh. True when it was kept. The log says why not.
 */
export async function keepSession(kit: StepKit, at: KeepPlace): Promise<boolean> {
  const { ctx } = kit;
  const { log } = ctx;
  const notKept = (why: string): false => {
    log.step(`The session was not kept: ${why}`);
    return false;
  };
  if (!at.control.keepSession) return notKept("the control function keeps no sessions");
  const folder = path.basename(ctx.workDir);
  if (!RUN_FOLDER.test(folder)) return notKept("the run's folder has a name a later run cannot use");
  try {
    // Saved to the branch: the next run starts from that commit, and there is no patch to keep.
    const patch = at.saved ? { raw: Buffer.alloc(0), truncated: false } : await agentPatch(kit, at);
    if (patch.truncated || patch.raw.length > RESUME_LIMITS.patchBytes) {
      return notKept("the files Claude changed are larger than a pull request may be");
    }
    // As the agent: see above.
    const file = sessionFile(ctx.agent.home, at.agentRepo, at.sessionId);
    const read = await ctx.exec("cat", ["--", file], {
      cwd: "/",
      env: { PATH: ctx.path, LANG: "C.UTF-8" },
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      timeoutMs: kit.within(60_000),
      maxBytes: RESUME_LIMITS.sessionBytes + 1,
      keep: "head",
    });
    if (read.code !== 0 || read.raw.length === 0) return notKept("Claude Code's session file could not be read");
    if (read.truncated || read.raw.length > RESUME_LIMITS.sessionBytes) return notKept("Claude Code's session file is too large");
    if (log.knownSecrets().some((secret) => read.raw.includes(secret) || patch.raw.includes(secret))) {
      return notKept("it holds one of the worker's credentials");
    }
    const what: KeptSession = {
      sessionId: at.sessionId,
      base: at.base,
      folder,
      session: kept(read.raw),
      patch: patch.raw.length > 0 ? kept(patch.raw) : null,
      ...(at.stop ? { stop: at.stop } : {}),
      ...(at.skills ? { skills: at.skills } : {}),
    };
    const addresses = await at.control.keepSession(what);
    if (!addresses) return notKept("the control function did not take it");
    const put = at.put ?? defaultPut;
    const upload = async (url: string, body: Buffer) => {
      const answer = await put(url, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "content-length": String(body.length) },
        body,
        signal: AbortSignal.timeout(kit.within(2 * 60_000)),
      });
      if (!answer.ok) throw new Error(`S3 answered ${answer.status}`);
    };
    await upload(addresses.session, read.raw);
    if (addresses.patch !== null) await upload(addresses.patch, patch.raw);
    log.step(
      `Kept the session: ${what.session.bytes} bytes, and ${what.patch ? `${what.patch.bytes} bytes of changes` : "no changes"}`,
    );
    return true;
  } catch (error) {
    return notKept(log.clean(kit.describe(error)).slice(0, 300));
  }
}

/** A kept session's files, as downloaded and checked against what was kept. */
export interface KeptFiles {
  session: Buffer;
  patch: Buffer | null;
}

/**
 * Downloads a kept session's files, each checked against its size and SHA-256. First thing, before
 * the run changes folder or commit for the session: a run that cannot have them starts afresh
 * where any run starts. Why not, when it cannot.
 */
export async function fetchKept(kit: StepKit, resume: ResumePoint, get: GetKept = defaultGet): Promise<KeptFiles | string> {
  const fetched = async (file: KeptFile & { url: string }): Promise<Buffer | null> => {
    try {
      const data = await get(file.url, file.bytes, AbortSignal.timeout(kit.within(2 * 60_000)));
      return data.length === file.bytes && sha256(data) === file.sha256 ? data : null;
    } catch {
      return null;
    }
  };
  const session = await fetched(resume.session);
  if (!session) return "Claude Code's session file could not be downloaded as it was kept";
  const patch = resume.patch ? await fetched(resume.patch) : null;
  if (resume.patch && !patch) return "the files Claude had changed could not be downloaded as they were kept";
  return { session, patch };
}

/**
 * Puts a kept session back, before Claude Code starts: Claude Code's session file where Claude
 * Code looks for it, and the files Claude had changed into the agent's copy, which is on the
 * kept base by then. Null when the session is back. Otherwise why not: the copy is as it was,
 * and the run starts afresh.
 */
export async function pickUpSession(
  kit: StepKit,
  at: { agentRepo: string; resume: Pick<Resuming, "sessionId">; files: KeptFiles },
): Promise<string | null> {
  const { ctx } = kit;
  const { resume } = at;
  const { session, patch } = at.files;

  // As the agent, from outside its folder: the agent owns its copy and its home.
  const asAgent = (command: string, args: string[], more: Partial<ExecOptions> = {}) =>
    ctx.exec(command, args, {
      cwd: "/",
      env: { PATH: ctx.path, HOME: ctx.agent.home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
      uid: ctx.agent.uid,
      gid: ctx.agent.gid,
      timeoutMs: kit.within(2 * 60_000),
      ...more,
    });
  const file = sessionFile(ctx.agent.home, at.agentRepo, resume.sessionId);
  const wrote = await asAgent("sh", ["-c", 'umask 077 && mkdir -p -- "$1" && cat > "$2"', "sh", path.dirname(file), file], {
    input: session,
  });
  if (wrote.code !== 0) return "Claude Code's session file could not be put back";
  // Claude Code reports the session's use from here on as a whole: what it had used goes first (usage.ts).
  ctx.usage?.seed(resume.sessionId, session);
  if (patch) {
    // git apply changes nothing unless the whole patch applies.
    const applied = await asAgent("git", ["-C", at.agentRepo, "apply", "--whitespace=nowarn"], { input: patch });
    if (applied.code !== 0) {
      ctx.log.output("git apply (agent)", applied.stderr);
      return "the files Claude had changed do not apply to the copy";
    }
  }
  return null;
}

/**
 * A session saved against a branch's commit, picked up after the branch moved on by one merge
 * the run itself pushed: the default branch's newest commits, merged in (steps/newest.ts), and
 * its worker lost before it saved again. The branch is at that merge, `onto`, whose first parent
 * is the commit the session worked from, `from`. Claude's files are carried onto it as git's
 * three-way merge has them, in the runner's clone, without touching its files: the session goes
 * on from `onto`, with its files as a patch against that.
 *
 * Any other move of the branch is not this, and gives why in a few words; so does a carry where
 * Claude's files and the merge changed the same lines: the run starts afresh then, as before.
 */
export async function carryOnto(
  kit: StepKit,
  at: { trusted: string; from: string; onto: string; patch: Buffer | null; author: { name: string; email: string } },
): Promise<{ patch: Buffer | null } | string> {
  const moved = "its branch has moved on since its work was saved";
  const parents = (
    await kit.git(at.trusted, ["rev-list", "--parents", "-n", "1", at.onto], { what: "Reading the branch's last commit" })
  ).stdout
    .trim()
    .split(/\s+/);
  // A merge: the commit itself, then its first parent, the session's commit, then what came in.
  if (parents.length < 3 || parents[1] !== at.from) return moved;
  if (at.patch === null) return { patch: null };
  const ident = ["-c", `user.name=${at.author.name}`, "-c", `user.email=${at.author.email}`];
  try {
    // Claude's files on the session's commit, as a commit of their own, made in the index only.
    await kit.git(at.trusted, ["read-tree", at.from], { what: "Reading the session's commit" });
    const applied = await kit.git(at.trusted, ["apply", "--cached", "--whitespace=nowarn"], {
      what: "Putting Claude's files on the session's commit",
      input: at.patch,
      allow: [1],
    });
    if (applied.code !== 0) return "the files Claude had changed do not apply to the commit they were saved against";
    const tree = (await kit.git(at.trusted, ["write-tree"], { what: "Reading Claude's files" })).stdout.trim();
    const work = (
      await kit.git(at.trusted, [...ident, "commit-tree", tree, "-p", at.from, "-m", "Claude's files as saved"], { what: "Committing Claude's files" })
    ).stdout.trim();
    // Onto the merge: what git puts together by itself, or nothing.
    const merged = await kit.git(at.trusted, ["merge-tree", "--write-tree", at.onto, work], {
      what: "Carrying Claude's files onto the merge",
      allow: [1],
    });
    if (merged.code !== 0) return "the files Claude had changed meet the merge that came in on the same lines";
    const carried = merged.stdout.trim().split("\n")[0] ?? "";
    const patch = (
      await kit.git(at.trusted, ["diff", "--binary", "--full-index", at.onto, carried], {
        what: "Reading Claude's files on the merge",
        maxBytes: 64 * 1024 * 1024,
      })
    ).raw;
    return { patch: patch.length > 0 ? Buffer.from(patch) : null };
  } catch (error) {
    return `Claude's files could not be carried onto the merge (${kit.describe(error)})`;
  } finally {
    // The clone's index as its files are: on the branch's commit.
    await kit.git(at.trusted, ["read-tree", at.onto], { what: "Reading the branch's commit" }).catch(() => undefined);
  }
}
