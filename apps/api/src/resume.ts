import {
  RESUME_LIMITS,
  RUN_ID,
  isRecord,
  readAsk,
  readKeptSession,
  ticketOfBranch,
  type CodeClaims,
  type KeptSession,
  type ResumePoint,
  type RunInput,
  type RunSkills,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { questionsIn } from "./home";
import { json, type HttpResponse } from "./http";
import { SAVED_LINE, readNotes, saysKept, type NoteKind } from "./messages";
import type { Deps, ObjectStorePort } from "./ports";
import { BRANCH_LINE, REPO_LINE, readStopNote } from "./web/runs/notes";
import { closeParked, readParkedAnswer, type SessionObjects } from "./web/runs/sessions";

/**
 * Picking a Claude Code session back up (docs/sessions.md, core's resume.ts).
 *
 * A coding run that stops with Claude's questions keeps its session: before its result, its
 * worker sends what it keeps (POST /runs/resume), and uploads Claude Code's session file and
 * the files Claude had changed through addresses signed here. The record and both files live
 * under transcripts/sessions/<runId>/, beside the session's asks, so the bucket keeps them for
 * 30 days and the control function's role already reads and writes them there.
 *
 * The ticket's next coding run, on the same repository and branch, picks the session up: its
 * token names the run it resumes (resumableRun, at launch), and its input gives that run's
 * record with an address to download each file from (resumePointFor). A run that cannot pick
 * it up, for whatever reason, starts afresh, as every run did before.
 */

export const keptKey = (runId: string) => `transcripts/sessions/${runId}/resume.json`;
export const sessionFileKey = (runId: string) => `transcripts/sessions/${runId}/session.jsonl`;
export const patchKey = (runId: string) => `transcripts/sessions/${runId}/changes.patch`;

/** The type both files are uploaded with. Neither is ever served to a browser. */
export const KEPT_TYPE = "application/octet-stream";
/** How long an upload address works. The worker asks right before it uploads. */
const UPLOAD_SECONDS = 5 * 60;
/** How long a download address works. The worker downloads as it starts. */
const DOWNLOAD_SECONDS = 30 * 60;
const DAY_MS = 24 * 60 * 60_000;

/** The record kept for a run: what its worker said, and whose it is. */
interface KeptRecord extends KeptSession {
  v: 1;
  runId: string;
  issueId: string;
  repo: string;
  branch: string;
  /** ISO 8601: when the run kept it, as it stopped. */
  at: string;
}

/**
 * POST /runs/resume from a coding run that stopped with Claude's questions: keeps what it says,
 * and gives an address to upload each file to, for exactly its size. The run's token and the
 * ticket have been checked by then: a run that has ended is told no before it gets here. As
 * with the transcript, a refusal is a 409: the run should not wait at its end for this.
 */
export async function keepSession(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  const kept = readKeptSession(body);
  if (typeof kept === "string") return json(400, { error: `not a session to keep: ${kept}` });
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket to keep sessions in yet" });
  const record: KeptRecord = {
    v: 1,
    runId: claims.runId,
    issueId: claims.issueId,
    repo: claims.repo,
    branch: claims.branch,
    at: new Date(deps.now()).toISOString(),
    ...kept,
  };
  try {
    await objects.putJson(keptKey(claims.runId), record);
    const session = await objects.uploadUrl(sessionFileKey(claims.runId), KEPT_TYPE, UPLOAD_SECONDS, {
      bytes: kept.session.bytes,
    });
    const patch = kept.patch
      ? await objects.uploadUrl(patchKey(claims.runId), KEPT_TYPE, UPLOAD_SECONDS, { bytes: kept.patch.bytes })
      : null;
    return json(200, { contentType: KEPT_TYPE, session, patch });
  } catch (error) {
    deps.recent.note("POST /runs/resume", `the session of run ${claims.runId} could not be kept: ${safeReason(error)}`);
    return json(409, { error: "the session could not be kept" });
  }
}

/** How long the result waits before it reads a kept record again that the bucket could not give. */
export const KEPT_AGAIN_MS = 1_000;

/**
 * What the bucket keeps of Claude's session for this very run, as its record says: its worker
 * keeps one before it reports. The record is written before the worker uploads the files, so it
 * counts only once they are there (filesThere).
 *
 * Null only for a definite answer: no record, or a file missing or of another size. A bucket
 * that could not be asked is not one: the record is read again a moment later, and a record
 * whose files could not be looked at is taken at its word, as for a bucket that cannot say
 * sizes. Its next run that finds a file missing looks on the shared disk, or starts afresh and
 * says so (pickUpFor). Null too when even the second read fails: the recent notes say so.
 */
export async function keptRecordOf(claims: CodeClaims, deps: Deps): Promise<KeptRecord | null> {
  const objects = deps.ui.objects;
  if (!objects) return null;
  const where = "POST /runs/result";
  let value: unknown;
  try {
    value = await objects.getJson(keptKey(claims.runId));
  } catch (error) {
    deps.recent.note(where, `the session of run ${claims.runId} could not be read, so it is read again: ${safeReason(error)}`);
    await deps.sleep(KEPT_AGAIN_MS);
    try {
      value = await objects.getJson(keptKey(claims.runId));
    } catch (again) {
      deps.recent.note(where, `the session of run ${claims.runId} could not be read again, so its ticket does not say it is kept: ${safeReason(again)}`);
      return null;
    }
  }
  const kept = keptFor(value, claims, claims.runId);
  if (!kept) return null;
  try {
    return (await filesThere(objects, kept)) ? kept : null;
  } catch (error) {
    deps.recent.note(where, `the files of run ${claims.runId}'s session could not be looked at, so its record is taken at its word: ${safeReason(error)}`);
    return kept;
  }
}

/**
 * Whether a kept session's files are in the bucket, each at the size its record says. Its worker
 * uploads them after the record is written, and an upload may fail: a record without its files
 * is as no record. A bucket that cannot say sizes is taken at its record's word.
 */
async function filesThere(objects: ObjectStorePort, kept: KeptRecord): Promise<boolean> {
  if (!objects.sizeOf) return true;
  const [session, patch] = await Promise.all([
    objects.sizeOf(sessionFileKey(kept.runId)),
    kept.patch ? objects.sizeOf(patchKey(kept.runId)) : Promise.resolve(null),
  ]);
  return session === kept.session.bytes && (kept.patch === null || patch === kept.patch.bytes);
}

/** A kept record, checked against the run that picks it up. Null when it is not one. */
function keptFor(value: unknown, claims: CodeClaims, resumes: string): KeptRecord | null {
  if (!isRecord(value) || value.v !== 1) return null;
  if (value.runId !== resumes || value.issueId !== claims.issueId) return null;
  if (value.repo !== claims.repo || value.branch !== claims.branch) return null;
  if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) return null;
  const kept = readKeptSession(value);
  if (typeof kept === "string") return null;
  return { v: 1, runId: resumes, issueId: claims.issueId, repo: claims.repo, branch: claims.branch, at: value.at, ...kept };
}

/**
 * Where a coding run picks up, for its input: the record of the run its token names, with an
 * address to download each file from (`resume`). When the bucket keeps nothing of that run, as
 * when its worker was lost before it could keep its session, the run looks for the run's last
 * save on the shared disk instead (`resumeShared`): only the worker can read that disk. So does a
 * run whose bucket is missing or cannot be read now. Neither
 * when the run starts afresh: its token names none, what was kept is another ticket's,
 * repository's or branch's, or it was kept more than RESUME_LIMITS.days ago.
 *
 * With `resume` comes the skills that run went by (`skills`), when its worker kept them: the run
 * goes on with what it started with, whatever Settings → Skills says now. A record from before
 * keeps none, and the run reads the settings as they are.
 */
export async function pickUpFor(claims: CodeClaims, deps: Deps): Promise<Pick<RunInput, "resume" | "resumeShared" | "afresh" | "skills">> {
  const resumes = claims.resumes;
  const objects = deps.ui.objects;
  if (!resumes || !RUN_ID.test(resumes)) return {};
  const sessions = deps.ui.runs.sessions ?? null;
  // The run before is not gone on from: an ask it left open for later is withdrawn, so that no
  // page asks it any more, and an answer to it never lands on this run's questions.
  const afresh = async (why: string) => {
    if (sessions) await closeParked(sessions, resumes, deps.now());
    return { afresh: { runId: resumes, why } };
  };
  // What the bucket cannot say, the shared disk may hold: the worker checks a save there against
  // its own ticket, repository, branch and run before it goes on from it (readSave).
  if (!objects) return { resumeShared: { runId: resumes } };
  try {
    const record = await objects.getJson(keptKey(resumes));
    const answeredFor = async () => {
      const answered = sessions ? await parkedAnswerFor(sessions, resumes, deps) : undefined;
      return answered ? { answered } : {};
    };
    if (record === null) return { resumeShared: { runId: resumes, ...(await answeredFor()) } };
    const kept = keptFor(record, claims, resumes);
    if (!kept) return await afresh("what it kept is another ticket's, repository's or branch's");
    if (deps.now() - Date.parse(kept.at) > RESUME_LIMITS.days * DAY_MS) return await afresh(`it was kept more than ${RESUME_LIMITS.days} days ago`);
    // The record without its files (an upload failed): its worker left its work on the shared disk.
    if (!(await filesThere(objects, kept))) return { resumeShared: { runId: resumes, ...(await answeredFor()) } };
    const session = { ...kept.session, url: await objects.downloadUrl(sessionFileKey(resumes), DOWNLOAD_SECONDS, { reader: "service" }) };
    const patch = kept.patch
      ? { ...kept.patch, url: await objects.downloadUrl(patchKey(resumes), DOWNLOAD_SECONDS, { reader: "service" }) }
      : null;
    const resume: ResumePoint = {
      runId: resumes,
      sessionId: kept.sessionId,
      base: kept.base,
      folder: kept.folder,
      session,
      patch,
      ...(kept.stop ? { stop: kept.stop } : {}),
      ...(await answeredFor()),
      at: kept.at,
    };
    return { resume, ...(kept.skills ? { skills: kept.skills } : {}) };
  } catch (error) {
    deps.recent.note("GET /runs/input", `the session of run ${resumes} could not be read, so the shared disk is looked at: ${safeReason(error)}`);
    return { resumeShared: { runId: resumes } };
  }
}

/** The skills run `runId` went by, as it kept them with its session. None from before, or when nothing can be read. */
export async function keptSkillsOf(deps: Deps, runId: string): Promise<RunSkills | undefined> {
  const objects = deps.ui.objects;
  if (!objects || !RUN_ID.test(runId)) return undefined;
  try {
    const kept = readKeptSession(await objects.getJson(keptKey(runId)));
    return typeof kept === "string" ? undefined : kept.skills;
  } catch {
    return undefined;
  }
}

/**
 * The answer to the ask the kept run left for later, when it was answered on the run's page:
 * the session goes on with it. When it was not (the answer went into the ticket), the ask is
 * withdrawn now, so no page asks for it any more; then read again, as an answer taken first
 * stays. None, when it cannot be read: the ticket says what the person answered all the same.
 */
async function parkedAnswerFor(objects: SessionObjects, runId: string, deps: Deps): Promise<ResumePoint["answered"]> {
  try {
    let taken = await readParkedAnswer(objects, runId);
    if (taken === null) {
      await closeParked(objects, runId, deps.now());
      taken = await readParkedAnswer(objects, runId);
    }
    const ask = taken ? readAsk(taken.ask) : null;
    return taken && ask ? { ask, record: taken.record } : undefined;
  } catch (error) {
    deps.recent.note("GET /runs/input", `the answer to run ${runId}'s question could not be read: ${safeReason(error)}`);
    return undefined;
  }
}

/**
 * The run a new coding run picks up, by the ticket's notes: its newest run, when that run
 * stopped with Claude's questions, at its time limit, or because it could not finish, or its
 * worker was lost, on the same repository and branch, and nobody stopped it. Null otherwise.
 * Notes of a request that started nothing do not count: they come between a run and the next
 * one, as when the ticket waited for a free slot. One out of time or that could not finish is
 * picked up only when its note says Claude's session is kept (KEPT_LINE). One whose worker was
 * lost (AWS took its machine, or it ran out of memory) left its work on the shared disk, saved
 * as it went: the new run looks for it there (pickUpFor).
 */
export function resumableRun(said: readonly string[], repo: string, branch: string, pull?: number): string | null {
  const pick = pickFrom(said, repo, branch, pull);
  return pick !== null && pick.why === null ? pick.runId : null;
}

/**
 * Why the ticket's next coding run does not go on from its run before, in a few words, when that
 * run was a coding run that ended: the run's page says so as it starts afresh (RunInput.afresh).
 * Null when it does go on from it, or there is nothing to say: no run before, or one that never
 * worked on the code (a plan, a worker that did not start).
 */
export function whyNotPickedUp(said: readonly string[], repo: string, branch: string, pull?: number): { runId: string; why: string } | null {
  const pick = pickFrom(said, repo, branch, pull);
  return pick !== null && pick.why !== null ? { runId: pick.runId, why: pick.why } : null;
}

/** The kinds of end that keep Claude's session when its note says so (KEPT_LINE), since 2026-12-11 every one a worker reports. */
const KEEPS: readonly NoteKind[] = ["blocked", "timed_out", "failed", "no_changes", "pr_opened"];
/** The kinds of end that never worked on the code: nothing to go on from, and nothing to say. */
const NOT_CODE: readonly NoteKind[] = ["planned", "no_plan", "worker_not_started"];

/** The ticket's run before, and why it is not picked up (null: it is). Null when there is none to speak of. */
function pickFrom(said: readonly string[], repo: string, branch: string, pull?: number): { runId: string; why: string | null } | null {
  const notes = readNotes(said);
  let at = notes.length - 1;
  while (at >= 0 && (notes[at] === null || notes[at]!.state === "did not start")) at--;
  const last = notes[at];
  if (!last || last.state !== "ended" || NOT_CODE.includes(last.kind)) return null;
  const { runId } = last;
  const no = (why: string) => ({ runId, why });
  const body = said[at]!;
  // Stopped from the web app: whoever stopped it did not want it to go on.
  if (last.kind === "stopped" || said.some((one) => readStopNote(one)?.runId === runId)) return no("it was stopped from Autopilot");
  // A task a person stopped in AWS is never picked up again, as with Stop in the web app.
  if (last.kind === "worker_quiet" && stoppedByPerson(body)) return no("its task was stopped in AWS");
  // The pull request it added to was merged or closed: that work is over.
  if (last.kind === "pull_over") return no("its pull request was merged or closed, so this run starts on a new branch");
  const asked = last.kind === "blocked" && questionsIn(body).length > 0;
  const kept = KEEPS.includes(last.kind) && saysKept(body);
  // Lost with its worker (AWS took its machine, or it ran out of memory), or stopped by AWS or by
  // a self-hosted install's own stop or upgrade: its work is on the shared disk, saved as it went.
  const lost = last.kind === "worker_quiet" || last.kind === "interrupted";
  if (!asked && !kept && !lost) return no("it kept no session to go on from");
  // A session that ended in a pull request goes on only in a run that adds to that pull request.
  if (last.kind === "pr_opened" && !(pull !== undefined && last.prUrl?.endsWith(`/pull/${pull}`))) {
    return no("its pull request is not the one this run adds to");
  }
  const started = said.find((one, i) => notes[i]?.runId === runId && notes[i]!.state === "started");
  if (started === undefined) return no("its start is not on the ticket");
  if (REPO_LINE.exec(started)?.[1] !== repo) return no("it worked in another repository");
  const before = BRANCH_LINE.exec(started)?.[1];
  if (before !== branch) {
    // A ticket's next round: its pull request was merged or closed (core's roundBranch).
    const sameTicket = before !== undefined && ticketOfBranch(before) !== null && ticketOfBranch(before) === ticketOfBranch(branch);
    return no(sameTicket ? "its pull request was merged or closed, so this run works on a new branch" : "it worked on another branch");
  }
  return { runId, why: null };
}

/** Whether a note that a run's task was found stopped says a person stopped it: ECS's stop code, as the note quotes it. */
const stoppedByPerson = (body: string): boolean => /^stop code: UserInitiated$/m.test(body.replace(/\r\n?/g, "\n"));

/**
 * The commit an earlier run of the ticket saved Claude's work to on this branch, by the ticket's
 * notes: the newest end of a run that says so, of a run on this repository and branch, with no
 * pull request opened since. A run builds on it (CodeClaims.saved) instead of being refused for
 * a branch in the way. Null when there is none.
 */
export function savedOn(said: readonly string[], repo: string, branch: string): string | null {
  const notes = readNotes(said);
  for (let at = notes.length - 1; at >= 0; at--) {
    const note = notes[at];
    if (!note || note.state !== "ended") continue;
    // From a pull request on, the branch is that pull request's: adding to it is another way in.
    if (note.kind === "pr_opened") return null;
    const found = said[at]!
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => SAVED_LINE.exec(line.trim()))
      .find((match): match is RegExpExecArray => match !== null);
    if (!found || found[1] !== branch) continue;
    const started = said.find((body, i) => notes[i]?.runId === note.runId && notes[i]!.state === "started");
    if (started === undefined) continue;
    if (REPO_LINE.exec(started)?.[1] === repo && BRANCH_LINE.exec(started)?.[1] === branch) return found[2]!;
  }
  return null;
}
