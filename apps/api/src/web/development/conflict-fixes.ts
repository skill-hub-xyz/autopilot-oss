import { randomBytes } from "node:crypto";
import {
  CONFLICTS_CLAUDE,
  currentClaudeModel,
  head,
  isAutopilotBranch,
  isClaudeEffort,
  isModelId,
  isRecord,
  redact,
  repoFullName,
  type ConflictResult,
  type ConflictsClaude,
  type MergeRequest,
  type RepoTarget,
} from "@autopilot/core";
import type { PullDetail } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import { TASK_MINUTES, launchTask, type TaskOutcome } from "../../launch";
import type { Deps, WebMemory } from "../../ports";
import { readPause } from "../../store";
import type { ConditionalObjects } from "../settings/lease";
import { byAutopilot, targetOf, type Own } from "./facts";
import { AGAIN, DraftBusy, oneLine, plainText, untilWritten } from "../tickets/record";

/**
 * A pull request's merge conflicts, fixed by Claude: what is kept of each fix, and how one is
 * started. The page's side is conflicts.ts, the worker's calls are tasks/conflicts.ts, and a
 * feature's merge starts one here when a pull request it is to merge conflicts (features.ts).
 *
 * A fix is a worker task (apps/worker/src/modes/conflicts.ts). It merges the base branch into
 * the pull request's branch, Claude resolves what conflicts, and the merge commit is pushed to
 * that same branch: a merge, never a rebase, so what was reviewed stays as it was. It starts on a
 * person's click and on nothing else, and never while Autopilot is paused: it pushes.
 *
 * Each pull request has one object in the bucket, `config/conflicts/<owner>/<name>/<number>.json`:
 * the fix asked for last, with what it did. Every write names the version it read, as an
 * explanation's do (explanations.ts): two presses at the same moment start one task, a second
 * press joins the first, and a task that reports late cannot undo a newer ask.
 *
 * A fix that Merge started carries the merge that follows it (`merge`). Those are also named in
 * one small list, `config/conflicts/merging.json`, which the minute's tick reads: it merges once
 * the fix is pushed and the checks of its commit allow it (conflicts.ts).
 */

export const CONFLICTS_NO_BUCKET = "Autopilot has no bucket to keep a fix in yet";

/** Every try found the fix changed meanwhile by something else. */
export const CONFLICTS_BUSY = "Someone else asked at the same moment. Try again in a moment.";

/** What a merge says of a pull request that conflicts. */
export const CONFLICTS_BLOCK = "It has merge conflicts with its base branch.";

/** The merge that follows a fix: Merge was pressed on a pull request that conflicts. */
export interface MergeAfter {
  state: "waiting" | "merged" | "stopped";
  /** Who pressed Merge: their login, and GitHub's number for them, which the merge goes out as. */
  by: string;
  /** Left out by a fix kept before merges went out in the person's name: found by `by` then. */
  byId?: number;
  /**
   * What the press named: every pull request of the feature still to merge then, in the plan's
   * order, each with the commit and the marks the page showed.
   */
  pulls: MergeRequest[];
  /** While it waits, what on; once it stopped, why. */
  note?: string;
  /** ms: when it merged or stopped. */
  at?: number;
}

export interface ConflictRecord {
  v: 1;
  /** owner/name, as Autopilot names the repository. */
  repo: string;
  pull: number;
  state: "fixing" | "fixed" | "failed";
  /** The task asked for last: its id. Only that task may push, and report. */
  runId: string;
  /** Who asked for it. */
  by: string;
  claude: ConflictsClaude;
  /** The head commit the fix is made on: the pull request's head when it was asked for. */
  headSha: string;
  /** ms */
  startedAt: number;
  endedAt?: number;
  /** The task, once ECS has started it. */
  taskArn?: string;
  /** Why nothing was pushed. */
  error?: string;
  /** The ticket, as Linear had it when the fix was asked for, masked: the task is told it. */
  ticket: { key: string; title: string; description: string };
  /** The branch it merges into: set when the task reads its input. */
  base?: string;
  /** What the fix did, once its commit is on the branch. */
  result?: ConflictResult;
  merge?: MergeAfter;
}

/** Where a pull request's fix is kept. */
export const conflictKey = (target: Pick<RepoTarget, "owner" | "name">, pull: number) =>
  `config/conflicts/${target.owner}/${target.name}/${pull}.json`;

/** A fix that has not reported by then has stopped, whatever ECS says. */
export const CONFLICTS_GIVE_UP_MS = (TASK_MINUTES.conflicts + 5) * 60_000;

/**
 * A request asks ECS for the task just after it keeps the fix as asked for. One with no task
 * this long after was left by a request that stopped: longer than the function may run.
 */
const LAUNCH_MS = 90_000;

export interface TaggedConflict {
  record: ConflictRecord;
  etag: string;
}

/** Null when no fix was ever asked for. Throws when the bucket cannot be read. */
export async function readTaggedConflict(
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
): Promise<TaggedConflict | null> {
  const read = await objects.getJsonTagged(conflictKey(target, pull));
  if (read === null || read.value === null || read.value === undefined) return null;
  if (!isConflictRecord(read.value, repoFullName(target), pull)) {
    throw new Error(`the fix of ${repoFullName(target)}#${pull} cannot be read`);
  }
  return { record: read.value, etag: read.etag };
}

/**
 * What writes a fix, or its note on the list: the copy's memory, when there is one, counts the
 * writes, so that the call or the tick that made one moves the change stamp (stamp.ts) and Home
 * shows a fix's start and end within seconds. Tests may leave the memory out.
 */
type Writer = Pick<Deps, "sleep"> & { webMemory?: Pick<WebMemory, "fixWrites"> };

/** How many times this copy has written a fix or the list of fixes: compare before and after a call. */
export const fixWrites = (deps: { webMemory?: Pick<WebMemory, "fixWrites"> }): number => deps.webMemory?.fixWrites ?? 0;

function wrote(deps: Writer): void {
  if (deps.webMemory) deps.webMemory.fixWrites = fixWrites(deps) + 1;
}

/**
 * Writes `next` where `read` was found: only when there was nothing there and still is not, or
 * over the version read when it is still that version. False when something else wrote first.
 */
async function writeConflict(
  deps: Writer,
  objects: ConditionalObjects,
  target: RepoTarget,
  read: TaggedConflict | null,
  next: ConflictRecord,
): Promise<boolean> {
  // The list of fixes follows (FIXES_KEY): named as under way before the fix is, so a ticket is
  // never shown waiting on a person while its fix goes; told how it ended after.
  const note = noteOf(next);
  const changed = read === null || !sameNote(noteOf(read.record), note);
  if (changed && underWay(note)) await keepNote(deps, objects, note);
  const condition = read === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
  const written = (await objects.putJsonIf(conflictKey(target, next.pull), next, condition)) !== null;
  if (written) wrote(deps);
  if (written && changed && !underWay(note)) await keepNote(deps, objects, note);
  return written;
}

/**
 * Changes a pull request's fix. `change` gets it as it is and gives the record to write over it,
 * or null to leave it. When the write finds it changed meanwhile, it is read again and `change`
 * made on it again. Null when there is none. Throws DraftBusy when it kept changing, and whatever
 * the bucket throws.
 */
export async function changeConflict(
  deps: Writer,
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
  change: (record: ConflictRecord) => ConflictRecord | null,
): Promise<{ record: ConflictRecord; written: boolean } | null> {
  return await untilWritten(deps, async () => {
    const read = await readTaggedConflict(objects, target, pull);
    if (read === null) return null;
    const next = change(read.record);
    if (next === null) return { record: read.record, written: false };
    return (await writeConflict(deps, objects, target, read, next)) ? { record: next, written: true } : AGAIN;
  });
}

const isText = (value: unknown): value is string => typeof value === "string";

function isConflictRecord(value: unknown, repo: string, pull: number): value is ConflictRecord {
  return (
    isRecord(value) &&
    value.v === 1 &&
    value.repo === repo &&
    value.pull === pull &&
    (value.state === "fixing" || value.state === "fixed" || value.state === "failed") &&
    isText(value.runId) &&
    isText(value.by) &&
    isText(value.headSha) &&
    typeof value.startedAt === "number" &&
    isRecord(value.claude) &&
    // The model it was started on, whether or not it is on the list now (Settings, Models).
    isModelId(value.claude.model) &&
    isClaudeEffort(value.claude.effort) &&
    isRecord(value.ticket) &&
    isText(value.ticket.key) &&
    isText(value.ticket.title) &&
    isText(value.ticket.description) &&
    (value.result === undefined || isRecord(value.result)) &&
    (value.merge === undefined ||
      (isRecord(value.merge) &&
        (value.merge.state === "waiting" || value.merge.state === "merged" || value.merge.state === "stopped") &&
        isText(value.merge.by) &&
        Array.isArray(value.merge.pulls)))
  );
}

/** Why a fix still marked as under way is over, or null while its task may still report. */
export async function whyItStopped(record: ConflictRecord, deps: Deps): Promise<string | null> {
  if (record.state !== "fixing") return null;
  const plain = "The task stopped without reporting.";
  const age = deps.now() - record.startedAt;
  if (age > CONFLICTS_GIVE_UP_MS) return plain;
  if (!record.taskArn) {
    if (age <= LAUNCH_MS) return null;
    // ECS may have started the task though its id was not kept: it is looked for by the fix's
    // run. Null, to look again next minute, when ECS does not answer.
    const listed = await deps.launcher.recentTasks().then(
      (tasks) => tasks.find((task) => task.runId === record.runId) ?? "none",
      () => null,
    );
    if (listed === null) return null;
    if (listed === "none") return record.base === undefined ? "The task did not start." : plain;
    if (listed.lastStatus !== "STOPPED") return null;
    const why = oneLine(listed.containerReason || listed.stoppedReason || "").slice(0, 200);
    return why ? `The task stopped without reporting: ${why}` : plain;
  }
  const state = await deps.launcher.describe(record.taskArn).catch(() => null);
  if (state?.lastStatus !== "STOPPED") return null;
  const why = oneLine(state.containerReason || state.stoppedReason || "").slice(0, 200);
  return why ? `The task stopped without reporting: ${why}` : plain;
}

/**
 * Whether a fix of the pull request's conflicts is at work now, by its own record: what a Merge
 * press joins, whatever commit the page read and whatever GitHub says of the pull request
 * meanwhile. Throws when the bucket cannot be read.
 */
export async function fixAtWork(deps: Deps, objects: ConditionalObjects, target: RepoTarget, pull: number): Promise<boolean> {
  const kept = (await readTaggedConflict(objects, target, pull))?.record ?? null;
  return kept?.state === "fixing" && (await whyItStopped(kept, deps)) === null;
}

/**
 * Why Autopilot does not fix a pull request's conflicts, in a few words; null when it may. It
 * has to be open, not a draft, one of Autopilot's own (byAutopilot) on one of Autopilot's
 * branches, and at the commit the person saw, when one is named. Its checks do not count: they
 * are of a commit the fix puts another on top of, and the merge after looks at that one's.
 */
export function fixBlock(
  pull: Pick<PullDetail, "state" | "draft" | "author" | "branch" | "headSha" | "url"> | null,
  own: Own,
  sha?: string,
): string | null {
  if (!pull) return "GitHub has no such pull request.";
  if (pull.state === "merged") return "It is merged already.";
  if (pull.state === "closed") return "It is closed.";
  if (pull.draft) return "It is a draft.";
  if (!byAutopilot(pull, own)) {
    return own.app === null ? "Autopilot could not tell its own pull requests apart just now." : "Autopilot did not open it: fix its conflicts on GitHub.";
  }
  if (!isAutopilotBranch(pull.branch)) return "Its branch is not one of Autopilot's: fix its conflicts on GitHub.";
  if (sha !== undefined && pull.headSha !== sha) return "It changed since this page read it. Look again first.";
  return null;
}

/**
 * The model and effort a request picks for a fix: the default for what it leaves out. An earlier
 * model is the one that took its place (core's currentClaudeModel), and one added in Settings,
 * Models and since removed is the default. Null when it names a model Autopilot does not know, or
 * an effort a person may not pick.
 */
export function conflictsPick(body: unknown): ConflictsClaude | null {
  const asked = isRecord(body) ? body : {};
  const model = currentClaudeModel(asked.model === undefined ? CONFLICTS_CLAUDE.model : asked.model);
  const effort = asked.effort === undefined ? CONFLICTS_CLAUDE.effort : asked.effort;
  return model !== null && isClaudeEffort(effort) ? { model, effort } : null;
}

/** How much of the ticket's description the task is told. */
const TICKET_TEXT = 8_000;

/** The ticket as a fix's task is told it. A credential pasted into it goes no further. */
export const ticketFor = (key: string, issue: { title: string; description: string }): ConflictRecord["ticket"] => ({
  key,
  title: redact(oneLine(issue.title)),
  description: head(redact(plainText(issue.description)).trim(), TICKET_TEXT),
});

// --- the merges that wait on a fix ----------------------------------------------------------

/** Where the fixes a merge waits on are named, for the tick. */
export const MERGING_KEY = "config/conflicts/merging.json";

/** One fix a merge waits on. */
export interface Waiting {
  /** owner/name */
  repo: string;
  pull: number;
}

const sameWaiting = (a: Waiting, b: Waiting) => a.pull === b.pull && a.repo.toLowerCase() === b.repo.toLowerCase();

/** The fixes a merge waits on. Throws when the bucket cannot be read. */
export async function readWaiting(objects: ConditionalObjects): Promise<{ list: Waiting[]; etag: string | null }> {
  const read = await objects.getJsonTagged(MERGING_KEY);
  if (read === null) return { list: [], etag: null };
  const kept = isRecord(read.value) && Array.isArray(read.value.waiting) ? read.value.waiting : [];
  const list = kept.flatMap((entry: unknown): Waiting[] =>
    isRecord(entry) && isText(entry.repo) && typeof entry.pull === "number" ? [{ repo: entry.repo, pull: entry.pull }] : [],
  );
  return { list, etag: read.etag };
}

/** Changes that list, on the version read: tried again when another write came first. */
async function changeWaiting(
  deps: Pick<Deps, "sleep">,
  objects: ConditionalObjects,
  change: (list: Waiting[]) => Waiting[] | null,
): Promise<void> {
  await untilWritten(deps, async () => {
    const read = await readWaiting(objects);
    const next = change(read.list);
    if (next === null) return true;
    const condition = read.etag === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
    return (await objects.putJsonIf(MERGING_KEY, { v: 1, waiting: next }, condition)) !== null ? true : AGAIN;
  });
}

/** Names a fix a merge waits on. Named before the fix is kept: a name with no fix behind it is dropped by the tick. */
export const addWaiting = (deps: Pick<Deps, "sleep">, objects: ConditionalObjects, entry: Waiting) =>
  changeWaiting(deps, objects, (list) => (list.some((each) => sameWaiting(each, entry)) ? null : [...list, entry]));

/** Takes the fixes whose merge is settled off the list. */
export const dropWaiting = (deps: Pick<Deps, "sleep">, objects: ConditionalObjects, gone: readonly Waiting[]) =>
  changeWaiting(deps, objects, (list) => {
    const left = list.filter((each) => !gone.some((entry) => sameWaiting(each, entry)));
    return left.length === list.length ? null : left;
  });

// --- the list of fixes, for Home ------------------------------------------------------------

/**
 * Every pull request's last fix, in a few words, in one small object: what Home and a ticket's
 * page read to tell a ticket whose fix goes (an agent's work) from one that waits on a person,
 * with one read of the bucket. Each fix's own object stays what counts: a note that says a fix
 * is under way is read there (fixing.ts), and the tick sets right one whose task was lost
 * (settleFixes). A note that ended is dropped a week after.
 */
export const FIXES_KEY = "config/conflicts/fixes.json";

/** One pull request's last fix, as the list keeps it. */
export interface FixNote {
  /** owner/name */
  repo: string;
  pull: number;
  /** The ticket's key. */
  ticket: string;
  runId: string;
  state: ConflictRecord["state"];
  merge?: MergeAfter["state"];
  /** Why nothing was pushed, or why the merge after stopped. */
  why?: string;
  /** ms */
  startedAt: number;
  endedAt?: number;
}

/** How long a fix that ended stays on the list. */
const NOTE_KEPT_MS = 7 * 86_400_000;

export function noteOf(record: ConflictRecord): FixNote {
  const why = record.state === "failed" ? record.error : record.merge?.state === "stopped" ? record.merge.note : undefined;
  const ended = record.merge?.at ?? record.endedAt;
  return {
    repo: record.repo,
    pull: record.pull,
    ticket: record.ticket.key,
    runId: record.runId,
    state: record.state,
    ...(record.merge ? { merge: record.merge.state } : {}),
    ...(why ? { why: oneLine(why).slice(0, 300) } : {}),
    startedAt: record.startedAt,
    ...(ended !== undefined ? { endedAt: ended } : {}),
  };
}

/** Under way: its task works, or the merge after it waits. */
export const underWay = (note: Pick<FixNote, "state" | "merge">) =>
  note.state === "fixing" || (note.state === "fixed" && note.merge === "waiting");

const sameNote = (a: FixNote, b: FixNote) => JSON.stringify(a) === JSON.stringify(b);
const sameFix = (a: Pick<FixNote, "repo" | "pull">, b: Pick<FixNote, "repo" | "pull">) =>
  a.pull === b.pull && a.repo.toLowerCase() === b.repo.toLowerCase();

function isNote(value: unknown): value is FixNote {
  return (
    isRecord(value) &&
    isText(value.repo) &&
    typeof value.pull === "number" &&
    isText(value.ticket) &&
    isText(value.runId) &&
    (value.state === "fixing" || value.state === "fixed" || value.state === "failed") &&
    (value.merge === undefined || value.merge === "waiting" || value.merge === "merged" || value.merge === "stopped") &&
    (value.why === undefined || isText(value.why)) &&
    typeof value.startedAt === "number" &&
    (value.endedAt === undefined || typeof value.endedAt === "number")
  );
}

/** The list of fixes. Throws when the bucket cannot be read. */
export async function readNotes(objects: ConditionalObjects): Promise<{ list: FixNote[]; etag: string | null }> {
  const read = await objects.getJsonTagged(FIXES_KEY);
  if (read === null) return { list: [], etag: null };
  const kept = isRecord(read.value) && Array.isArray(read.value.fixes) ? read.value.fixes : [];
  return { list: kept.filter(isNote), etag: read.etag };
}

/**
 * Puts a fix's note on the list in place of the one before, on the version read. Never throws:
 * a note not kept is set right by the next write of that fix, or by the tick.
 */
async function keepNote(deps: Writer, objects: ConditionalObjects, note: FixNote): Promise<void> {
  const now = Math.max(note.startedAt, note.endedAt ?? 0);
  await untilWritten(deps, async () => {
    const read = await readNotes(objects);
    const list = [
      ...read.list.filter((each) => !sameFix(each, note) && (underWay(each) || (each.endedAt ?? each.startedAt) > now - NOTE_KEPT_MS)),
      note,
    ];
    const condition = read.etag === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
    if ((await objects.putJsonIf(FIXES_KEY, { v: 1, fixes: list }, condition)) === null) return AGAIN;
    wrote(deps);
    return true;
  }).catch(() => undefined);
}

/**
 * The tick's part for the list: a fix it names as under way whose task stopped without a word is
 * said to have failed, as a page or the merge after would say it (whyItStopped), and a note that
 * fell behind its fix is set right. A fix whose merge waits is the merge's to settle
 * (mergesAfterFixes), and is named on that list again when it is not there: a start or a tick
 * that could not name it leaves it to the next minute, never stuck. One read of the bucket when no
 * fix goes. Never throws.
 */
export async function settleFixes(deps: Deps): Promise<string> {
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  const said: string[] = [];
  try {
    const { list } = await readNotes(objects);
    let named: Waiting[] | null = null;
    for (const note of list.filter(underWay)) {
      const target = targetOf(note.repo);
      if (!target) continue;
      const kept = (await readTaggedConflict(objects, target, note.pull))?.record ?? null;
      if (kept === null) continue;
      if (kept.merge?.state === "waiting") {
        const entry: Waiting = { repo: kept.repo, pull: kept.pull };
        try {
          named ??= (await readWaiting(objects)).list;
          if (!named.some((each) => sameWaiting(each, entry))) {
            await addWaiting(deps, objects, entry);
            named.push(entry);
            deps.recent.note("fixes", `the merge after the fix of ${kept.repo}#${kept.pull} was named again`);
          }
        } catch (error) {
          deps.recent.note("fixes", `the merge after the fix of ${kept.repo}#${kept.pull} was not named again: ${safeReason(error)}`);
        }
      }
      if (kept.state === "fixing" && kept.merge?.state !== "waiting") {
        const stopped = await whyItStopped(kept, deps);
        if (stopped !== null) {
          const ended = await changeConflict(deps, objects, target, note.pull, (now) =>
            now.runId === kept.runId && now.state === "fixing" ? endedAs(now, stopped, deps.now()) : null,
          );
          if (ended?.written) said.push(`the fix of ${target.name}#${note.pull} stopped without reporting`);
          continue;
        }
      }
      if (!sameNote(noteOf(kept), note)) await keepNote(deps, objects, noteOf(kept));
    }
  } catch (error) {
    deps.recent.note("fixes", `failed: ${safeReason(error)}`);
  }
  if (said.length > 0) deps.webMemory.home = undefined;
  return said.join("; ");
}

// --- starting a fix -------------------------------------------------------------------------

const STARTING = "fix conflicts";

export interface FixAsk {
  target: RepoTarget;
  number: number;
  /** The head commit the fix is made on: what the person saw. */
  headSha: string;
  by: string;
  claude: ConflictsClaude;
  ticket: ConflictRecord["ticket"];
  /** Set when Merge was pressed: the merge that follows the fix. */
  merge?: Pick<MergeAfter, "by" | "byId" | "pulls">;
  /** Where the task calls back: the function's own address. */
  baseUrl: string;
}

export type FixStart =
  /** `joined`: one was under way already, and this press follows it. */
  | { started: true; joined: boolean; record: ConflictRecord }
  /** Nothing was started, and why in plain words. `record` is the fix as it stands, if there is one. */
  | { started: false; why: string; record: ConflictRecord | null };

/**
 * Starts the fix of one pull request's conflicts, or joins the one under way: there is one fix
 * at a time for a pull request. A Merge pressed while a fix asked for alone is under way makes
 * the merge follow it. The caller has checked the pull request and the ticket (see fixBlock).
 * Never throws: what stopped it is said in words.
 */
export async function startFix(deps: Deps, objects: ConditionalObjects, ask: FixAsk): Promise<FixStart> {
  const name = `${repoFullName(ask.target)}#${ask.number}`;
  try {
    // A fix pushes a commit: while Autopilot is paused, nothing of its own starts.
    if ((await readPause(deps.ui.store)).paused) {
      return { started: false, why: "Autopilot is paused. Resume it to start new work.", record: null };
    }
  } catch (error) {
    deps.recent.note(STARTING, `the pause setting could not be read: ${safeReason(error)}`);
    return { started: false, why: "Autopilot could not tell whether it is paused just now.", record: null };
  }
  const waiting: Waiting = { repo: repoFullName(ask.target), pull: ask.number };
  const follows = (): MergeAfter => ({
    state: "waiting",
    by: ask.merge!.by,
    ...(ask.merge!.byId !== undefined ? { byId: ask.merge!.byId } : {}),
    pulls: ask.merge!.pulls,
  });

  let made: { record: ConflictRecord; fresh: boolean };
  try {
    made = await untilWritten(deps, async () => {
      const read = await readTaggedConflict(objects, ask.target, ask.number);
      const kept = read?.record ?? null;
      if (kept?.state === "fixing" && (await whyItStopped(kept, deps)) === null) {
        if (!ask.merge || kept.merge?.state === "waiting") return { record: kept, fresh: false };
        const joined: ConflictRecord = { ...kept, merge: follows() };
        await addWaiting(deps, objects, waiting);
        return (await writeConflict(deps, objects, ask.target, read, joined)) ? { record: joined, fresh: false } : AGAIN;
      }
      const next: ConflictRecord = {
        v: 1,
        repo: repoFullName(ask.target),
        pull: ask.number,
        state: "fixing",
        runId: randomBytes(6).toString("hex"),
        by: ask.by,
        claude: { model: ask.claude.model, effort: ask.claude.effort },
        headSha: ask.headSha,
        startedAt: deps.now(),
        ticket: ask.ticket,
        ...(ask.merge ? { merge: follows() } : {}),
      };
      if (ask.merge) await addWaiting(deps, objects, waiting);
      return (await writeConflict(deps, objects, ask.target, read, next)) ? { record: next, fresh: true } : AGAIN;
    });
  } catch (error) {
    if (error instanceof DraftBusy) return { started: false, why: CONFLICTS_BUSY, record: null };
    deps.recent.note(STARTING, `the fix of ${name} was not kept: ${safeReason(error)}`);
    return { started: false, why: "AWS could not be reached.", record: null };
  }
  // Named again once the fix is kept: a tick that read the list before then may have taken the
  // name off, finding no fix behind it yet.
  if (made.record.merge?.state === "waiting") {
    await addWaiting(deps, objects, waiting).catch((error: unknown) =>
      deps.recent.note(STARTING, `the merge after the fix of ${name} was not named again: ${safeReason(error)}`),
    );
  }
  // Home no longer has the ticket waiting on a person (fixing.ts).
  deps.webMemory.home = undefined;
  if (!made.fresh) return { started: true, joined: true, record: made.record };
  return await launch(deps, objects, ask, made.record);
}

/**
 * Asks ECS for the fix's task. When none starts, the fix says why at once, and a press starts it
 * afresh; a task that started after all finds its ask over, and stops.
 */
async function launch(deps: Deps, objects: ConditionalObjects, ask: FixAsk, record: ConflictRecord): Promise<FixStart> {
  const name = `${record.repo}#${record.pull}`;
  const mine = (now: ConflictRecord) => now.runId === record.runId && now.state === "fixing";
  const end = async (error: string): Promise<FixStart> => {
    const ended = await changeConflict(deps, objects, ask.target, record.pull, (now) =>
      mine(now) ? endedAs(now, error, deps.now()) : null,
    ).catch((cause: unknown) => {
      deps.recent.note(STARTING, `the fix's end was not kept: ${safeReason(cause)}`);
      return null;
    });
    return { started: false, why: error, record: ended?.record ?? null };
  };

  let started: TaskOutcome;
  try {
    started = await launchTask({
      deps,
      claims: { v: 1, kind: "conflicts", runId: record.runId, repo: record.repo, pull: record.pull },
      baseUrl: ask.baseUrl,
      claude: record.claude,
    });
  } catch (error) {
    deps.recent.note(STARTING, `the task for ${name} could not be started: ${safeReason(error)}`);
    return await end("The task could not be started: AWS did not answer.");
  }
  if (started.outcome === "busy") {
    return await end(`Every agent slot is in use: ${started.running} of ${started.limit}. Try again when a run ends.`);
  }

  // With the task's id, a look can tell a task that stopped from one at work, and lead to its log.
  const taskArn = started.taskArn;
  const kept = await changeConflict(deps, objects, ask.target, record.pull, (now) =>
    mine(now) && now.taskArn !== taskArn ? { ...now, taskArn } : null,
  ).catch((error: unknown) => {
    deps.recent.note(STARTING, `the task's id was not kept: ${safeReason(error)}`);
    return null;
  });
  deps.recent.note(
    STARTING,
    `${record.by} asked Claude to fix the conflicts of ${name}${record.merge ? ", and to merge after" : ""}`,
  );
  return { started: true, joined: false, record: kept?.record ?? { ...record, taskArn } };
}

/** What stops a merge that waited on a fix which pushed nothing. */
export const NOT_FIXED = "The conflicts were not fixed, so nothing was merged.";

/** A fix that ended with nothing pushed: it says why, and the merge that waited on it stops. */
export function endedAs(record: ConflictRecord, error: string, now: number): ConflictRecord {
  return {
    ...record,
    state: "failed",
    error,
    endedAt: now,
    ...(record.merge?.state === "waiting" ? { merge: { ...record.merge, state: "stopped", note: NOT_FIXED, at: now } } : {}),
  };
}
