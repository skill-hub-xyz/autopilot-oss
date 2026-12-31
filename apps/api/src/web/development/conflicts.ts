import {
  isRecord,
  repoFullName,
  type ConflictFix,
  type ConflictMerge,
  type ConflictsClaude,
  type FeatureConflicts,
  type FeatureMergeResult,
  type FixConflictsAnswer,
  type MergeRequest,
  type PullConflict,
  type RepoTarget,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { runsWorkflowsOnChanges } from "../../repo-checks";
import { readPause } from "../../store";
import type { WebCall } from "../route";
import type { ConditionalObjects } from "../settings/lease";
import {
  CONFLICTS_NO_BUCKET,
  NOT_FIXED,
  addWaiting,
  changeConflict,
  conflictsPick,
  dropWaiting,
  endedAs,
  fixBlock,
  readTaggedConflict,
  readWaiting,
  startFix,
  ticketFor,
  whyItStopped,
  type ConflictRecord,
  type MergeAfter,
  type Waiting,
} from "./conflict-fixes";
import {
  CHECKS_START_MS,
  byAutopilot,
  failedUnseen,
  freshPull,
  freshState,
  mergeBlock,
  reportedBlock,
  targetOf,
  type FreshPull,
  type Own,
} from "./facts";
import { GATE_UNREAD, GITHUB_UNREACHED, PERMISSION_UNREAD, featurePulls, gateFor, mergeFeature, type FeaturePullRead } from "./features";
import { ownOf } from "./own-pulls";

/**
 * Merge conflicts on Feature detail: where each of a ticket's pull requests stands with its base
 * branch and with the last fix of its conflicts, "Fix conflicts", and the merge that follows
 * a fix by itself. What is kept of a fix, and how one starts, is conflict-fixes.ts.
 *
 * Pressing Merge on a pull request that conflicts starts its fix with the merge to follow
 * (mergeFeature in features.ts). Nobody has to look for that merge to happen: the minute's tick
 * comes here (mergesAfterFixes), and once the fix's commit is on the branch it merges through
 * the same door as a person's press, mergeFeature, so everything a merge checks is checked: the
 * ticket still waits on a merge, each pull request is at the commit expected, and its checks
 * have passed. A check that failed on the fix's commit, a pull request that moved, or a conflict
 * that came back stops it, and the page says why.
 */

/** A merge that has waited this long after its fix on checks that never came stops, and says what it waited on. */
export const MERGE_GIVE_UP_MS = 60 * 60_000;

const iso = (ms: number) => new Date(ms).toISOString();

/** The id a task's log has on Runners: "agent-" and the last part of its ARN. */
const logOf = (taskArn: string | undefined): string | null => {
  const id = taskArn?.split("/").pop() ?? "";
  return /^[0-9a-f]{8,64}$/i.test(id) ? `agent-${id}` : null;
};

/** The merge that follows a fix, as the page sees it. */
function mergeOf(record: ConflictRecord, stopped: string | null, now: number): ConflictMerge | null {
  const merge = record.merge;
  if (!merge) return null;
  if (merge.state !== "waiting") return { state: merge.state, note: merge.note ?? null, at: merge.at === undefined ? null : iso(merge.at) };
  // Its fix pushed nothing: there is nothing to merge.
  if (stopped !== null || record.state === "failed") return { state: "stopped", note: NOT_FIXED, at: iso(record.endedAt ?? now) };
  if (record.state === "fixing") return { state: "waiting", note: "Autopilot merges once the conflicts are fixed.", at: null };
  // The tick has not come for it in far longer than a merge waits: it says so, and Merge is there to press.
  if (now - (record.endedAt ?? record.startedAt) > MERGE_GIVE_UP_MS + 10 * 60_000) {
    return { state: "stopped", note: "Autopilot did not get to the merge. Press Merge.", at: iso(now) };
  }
  return { state: "waiting", note: merge.note ?? "Waiting for the checks on the fix's commit.", at: null };
}

/** A fix as the page sees it. `stopped` says why one still marked as under way is over. */
export function fixOf(record: ConflictRecord, stopped: string | null, now: number): ConflictFix {
  const state = stopped !== null ? "failed" : record.state;
  return {
    state,
    by: record.by,
    model: record.claude.model,
    effort: record.claude.effort,
    startedAt: iso(record.startedAt),
    endedAt: record.endedAt === undefined ? (stopped !== null ? iso(now) : null) : iso(record.endedAt),
    log: logOf(record.taskArn),
    fromSha: record.headSha,
    result: state === "fixed" ? (record.result ?? null) : null,
    error: state === "failed" ? (stopped ?? record.error ?? "The fix failed, and nothing was pushed.") : null,
    merge: mergeOf(record, stopped, now),
  };
}

/** Where one pull request stands, as the page sees it. */
function shownOf(
  found: FeaturePullRead,
  record: ConflictRecord | null,
  own: Own,
  now: number,
  stopped: string | null = null,
): PullConflict {
  const { repo, pull, detail } = found;
  // GitHub still answers from before the fix's push: what it says of conflicts is of the old commit.
  const behind = record?.state === "fixed" && stopped === null && detail.headSha === record.headSha && record.result?.headSha !== detail.headSha;
  return {
    repo,
    pull: { repo: pull.repo, number: detail.number, url: detail.url, state: detail.state },
    headSha: detail.headSha,
    base: detail.base ?? record?.base ?? null,
    // Only an open pull request can conflict: GitHub says nothing of one that is merged or closed,
    // and for a while after a push it has not worked it out.
    conflicting: detail.state !== "open" || detail.mergeable === null || behind ? null : !detail.mergeable,
    blocked: fixBlock(detail, own),
    fix: record === null ? null : fixOf(record, stopped, now),
  };
}

/** Reads the bucket for a page. A failure is AWS's, and the page says so. */
async function inBucket<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new UpstreamError("AWS", error);
  }
}

/**
 * A pull request's last fix as it stands now, and why one still marked as under way is over: a
 * task that stopped without a word counts as failed. Throws when the bucket cannot be read.
 */
export async function fixNow(
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
  deps: Deps,
): Promise<{ record: ConflictRecord | null; stopped: string | null }> {
  let record = (await readTaggedConflict(objects, target, pull))?.record ?? null;
  let stopped: string | null = null;
  if (record?.state === "fixing") {
    stopped = await whyItStopped(record, deps);
    if (stopped !== null) {
      // Its result may have come in while ECS was asked, or another fix may have started.
      const asked: ConflictRecord = record;
      const again = (await readTaggedConflict(objects, target, pull).catch(() => null))?.record ?? asked;
      if (again.state !== "fixing" || again.runId !== asked.runId) {
        record = again;
        stopped = null;
      }
    }
  }
  return { record, stopped };
}

/** Where one pull request stands now: a task that stopped without a word counts as failed. */
async function standing(
  found: FeaturePullRead,
  objects: ConditionalObjects,
  own: Own,
  deps: Deps,
): Promise<PullConflict> {
  const target = targetOf(found.pull.repo);
  if (!target) return shownOf(found, null, own, deps.now());
  const { record, stopped } = await inBucket(() => fixNow(objects, target, found.detail.number, deps));
  return shownOf(found, record, own, deps.now(), stopped);
}

/**
 * GET /api/features/:key/conflicts: where each of the ticket's pull requests stands with its base
 * branch and with the last fix of its conflicts, in the order Feature detail's rows show them.
 * Nothing is started here, and nothing merged.
 */
export async function featureConflicts(key: string, deps: Deps): Promise<HttpResponse> {
  const feature = await featurePulls(key, deps);
  if (!feature) return json(404, { error: "no such ticket" });
  const objects = deps.ui.development.writes;
  const own = await ownOf(deps, feature.pulls.map((found) => found.detail));
  const pulls = await Promise.all(
    feature.pulls.map((found) => (objects ? standing(found, objects, own, deps) : shownOf(found, null, own, deps.now()))),
  );
  const body: FeatureConflicts = { key: feature.key, pulls, canFix: objects !== null, generatedAt: iso(deps.now()) };
  return json(200, body);
}

const SHA = /^[0-9a-f]{40}$/;

/** POST's body, checked: one pull request of a repository Autopilot works on, at the commit the page showed. */
function readFixRequest(body: unknown): { target: RepoTarget; number: number; sha: string; claude: ConflictsClaude } | string {
  const asked = isRecord(body) ? body : {};
  const target = typeof asked.repo === "string" ? targetOf(asked.repo) : undefined;
  const { number, sha } = asked;
  if (!target || typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 999_999_999) {
    return "name a pull request";
  }
  if (typeof sha !== "string" || !SHA.test(sha)) return "name a pull request";
  const claude = conflictsPick(asked);
  return claude === null ? "pick a model and an effort from the list" : { target, number, sha, claude };
}

const STARTING = "POST /api/features/:key/conflicts";

/**
 * POST /api/features/:key/conflicts, body { repo: "owner/name", number, sha, model?, effort? }:
 * asks Claude to fix the conflicts of one of the ticket's open pull requests, and stops there.
 * The pull request is then the person's to look at and merge.
 *
 * It is allowed where a merge of the feature would be, but for the conflict: the ticket waits on
 * a merge, and the pull request is one of its open ones, opened by Autopilot, at the commit the
 * page showed. One fix goes at a time for a pull request: a second press joins the first.
 *
 * 200 with the pull request as it stands and `refused`, which says in words why nothing was
 * started, or is null; 400 when no pull request is named; 404 when the ticket or the pull request
 * is not there; 409 when there is nowhere to keep a fix; 502 when Linear, GitHub or AWS could not
 * be asked.
 */
export async function fixConflicts({ request, params, body, who, deps }: WebCall): Promise<HttpResponse> {
  const asked = readFixRequest(body);
  if (typeof asked === "string") return json(400, { error: asked });
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: CONFLICTS_NO_BUCKET });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(500, { error: "this function cannot tell its own address" });
  const feature = await featurePulls(params.key ?? "", deps);
  if (!feature) return json(404, { error: "no such ticket" });
  const name = repoFullName(asked.target).toLowerCase();
  const found = feature.pulls.find((each) => each.pull.repo.toLowerCase() === name && each.detail.number === asked.number);
  if (!found) return json(404, { error: "the ticket has no such pull request" });
  const own = await ownOf(deps, [found.detail], true);
  const answer = (record: ConflictRecord | null, refused: string | null): HttpResponse => {
    const shown: FixConflictsAnswer = { ...shownOf(found, record, own, deps.now()), refused };
    return json(200, shown);
  };
  const kept = async () => (await readTaggedConflict(objects, asked.target, asked.number).catch(() => null))?.record ?? null;

  // The pull request first, then the ticket, as a merge would look at them.
  const block = fixBlock(found.detail, own, asked.sha);
  if (block) return answer(await kept(), block);
  if (found.detail.mergeable === true) return answer(await kept(), "GitHub says it has no conflicts with its base branch.");
  const gate = await gateFor(deps, feature.key, STARTING);
  if (!gate) return json(404, { error: "no such ticket" });
  if (gate.refused) return answer(await kept(), gate.refused);
  if (!gate.open.some((part) => part.target === asked.target && part.number === asked.number)) {
    return answer(await kept(), "It is not one of the feature's open pull requests.");
  }

  const start = await startFix(deps, objects, {
    target: asked.target,
    number: asked.number,
    headSha: asked.sha,
    by: who.login,
    claude: asked.claude,
    ticket: ticketFor(feature.key, feature.issue),
    baseUrl,
  });
  return start.started ? answer(start.record, null) : answer(start.record ?? (await kept()), start.why);
}

// --- the merge that follows a fix ------------------------------------------------------------

const AFTER = "merge after a fix";

type Next = { kind: "wait"; note: string } | { kind: "stop"; note: string } | { kind: "merged"; note?: string };
const wait = (note: string): Next => ({ kind: "wait", note });
const stop = (note: string): Next => ({ kind: "stop", note });

const same = (pull: { repo: string; number: number }, target: RepoTarget, number: number) =>
  pull.number === number && pull.repo.toLowerCase() === repoFullName(target).toLowerCase();

/**
 * Whether what holds a pull request back holds for good: it is not Autopilot's, a check or a
 * workflow on it failed, GitHub has more checks on it than are read, or it has no checks where
 * the press did not say so. Anything else may be different a minute later: checks that run, or
 * have not come yet.
 */
function holdsForGood(pull: FreshPull, own: Own, workflowsOnChanges: boolean | null, asked: MergeRequest): boolean {
  if (own.app !== null && !byAutopilot(pull, own)) return true;
  if (!pull.checksComplete || (pull.suites !== null && !pull.suites.complete)) return true;
  const past = asked.failedCheckIds ?? [];
  if (failedUnseen(pull, past)) return true;
  if (pull.suites !== null && pull.suites.failed > past.length) return true;
  return pull.checks === "none" && workflowsOnChanges === false && !asked.noChecks;
}

/**
 * What to do about a merge whose fix is on the branch: merge the feature now, wait a minute
 * more, or stop. The merge itself goes through mergeFeature, which checks everything a person's
 * merge is checked for; what is looked at here first only tells waiting from stopping.
 */
async function afterFix(deps: Deps, objects: ConditionalObjects, record: ConflictRecord, target: RepoTarget): Promise<Next> {
  const { result, merge } = record;
  if (!result || !merge) return stop(NOT_FIXED);
  // The fix's own build and tests come first: a merge by itself needs them to have passed.
  const failed = result.checks.find((check) => check.outcome === "failed");
  if (failed) return stop(`A check the fix ran did not pass (${failed.command}). Look at the fix, then press Merge.`);
  if (!result.checks.some((check) => check.outcome === "passed")) {
    return stop("The conflicts are fixed, but nothing could be built or tested after. Look at the fix, then press Merge.");
  }
  if ((await readPause(deps.ui.store)).paused) return wait("Autopilot is paused.");

  const key = record.ticket.key;
  const gate = await gateFor(deps, key, AFTER);
  if (!gate) return stop("The ticket is no longer one of Autopilot's in Linear.");
  if (gate.refused === GATE_UNREAD) return wait(gate.refused);
  const mine = gate.parts.find((part) => part.target === target && part.number === record.pull);
  if (mine?.state === "merged") return { kind: "merged", note: "It was merged meanwhile." };
  if (gate.refused) return stop(gate.refused);
  if (!gate.open.some((part) => part === mine)) return stop("It is no longer one of the feature's open pull requests.");

  const pulls: MergeRequest[] = [];
  for (const part of gate.open) {
    const name = `${part.target.name} #${part.number}`;
    const isFix = part === mine;
    const pressed = merge.pulls.find((pull) => same(pull, part.target, part.number));
    if (!pressed) return stop("The feature's pull requests changed since Merge was pressed. Look again, then press Merge.");
    // What the person saw fail was on the commit the fix replaced: nothing here is merged past a failed check.
    let asked: MergeRequest = isFix
      ? { repo: pressed.repo, number: pressed.number, sha: result.headSha, ...(pressed.noChecks ? { noChecks: true } : {}) }
      : pressed;
    if (!isFix) {
      // Another part of the same press may have had conflicts of its own.
      const other = (await readTaggedConflict(objects, part.target, part.number))?.record ?? null;
      if (other?.merge?.state === "waiting" && other.state === "fixing") return wait(`${name} is still being fixed.`);
      if (other?.merge?.state === "waiting" && other.state === "fixed" && other.result) {
        asked = { repo: pressed.repo, number: pressed.number, sha: other.result.headSha, ...(pressed.noChecks ? { noChecks: true } : {}) };
      }
    }
    const workflows = await runsWorkflowsOnChanges(deps, part.target.key);
    let pull: FreshPull | null;
    try {
      pull = await freshPull(deps, part.target.owner, part.target.name, part.number, workflows !== false);
    } catch (error) {
      deps.recent.note(AFTER, `GitHub could not be asked about ${part.target.name}#${part.number}: ${safeReason(error)}`);
      return wait(GITHUB_UNREACHED);
    }
    const own = await ownOf(deps, pull ? [pull] : [], true);
    if (!pull || pull.state !== "open" || pull.draft) return stop(`${name}: ${mergeBlock(pull, own, workflows, asked) ?? "It is not open."}`);
    // GitHub may answer from a moment before the push: the head is still the commit the fix was made on.
    if (isFix && pull.headSha === record.headSha) return wait(`${name}: GitHub does not show the fix's commit yet.`);
    if (pull.headSha !== asked.sha) {
      return stop(`${name} has new commits since ${isFix ? "its conflicts were fixed" : "Merge was pressed"}. Look again, then press Merge.`);
    }
    // A commit this new is not merged yet (reportedBlock), and what GitHub says of it may be of the one before.
    const committed = Date.parse(pull.committedAt ?? "");
    if (!Number.isNaN(committed) && deps.now() - committed < CHECKS_START_MS) {
      return wait(`${name}: Its checks may still be starting: the last commit is under 2 minutes old.`);
    }
    if (pull.mergeable === false) {
      return stop(
        isFix
          ? `${name} conflicts with its base branch again: the branch moved on while the fix was checked. Press Merge to fix it again.`
          : `${name} conflicts with its base branch. Press Merge to fix it.`,
      );
    }
    const past = asked.failedCheckIds ?? [];
    const block = mergeBlock(pull, own, workflows, asked) ?? reportedBlock(pull, workflows, deps.now(), past.length);
    if (block) {
      const words = `${name}${isFix ? ", on the fix's commit" : ""}: ${block}`;
      return holdsForGood(pull, own, workflows, asked) ? stop(words) : wait(words);
    }
    pulls.push(asked);
  }

  // No `fix`: a conflict that came back is not fixed again by itself. The person presses Merge for that.
  // In the name of who pressed it: when Autopilot cannot act as them now, it stops, and waits for a press.
  const response = await mergeFeature(key, { pulls }, `${merge.by}, after the conflicts were fixed,`, deps, {
    pressedBy: merge.by,
    presser: { id: merge.byId ?? null, login: merge.by },
  });
  let said: Partial<FeatureMergeResult> & { error?: unknown };
  try {
    said = JSON.parse(response.body) as typeof said;
  } catch {
    said = {};
  }
  if (response.statusCode !== 200) {
    return stop(`The merge was refused: ${typeof said.error === "string" ? said.error : `the server answered ${response.statusCode}`}.`);
  }
  const blame = said.failed
    ? `${targetOf(said.failed.repo)?.name ?? said.failed.repo} #${said.failed.number} was not merged. ${said.failed.reason}`
    : null;
  if ((said.merged ?? []).some((pull) => same(pull, target, record.pull))) return { kind: "merged", ...(blame ? { note: blame } : {}) };
  // Merged all the same: by another look at this same moment, or by a person on GitHub.
  const now = await freshState(deps, target.owner, target.name, record.pull).catch(() => null);
  if (now?.state === "merged") return { kind: "merged", note: "It was merged meanwhile." };
  const why = said.refused ?? blame ?? "The merge did not go through.";
  // GitHub not answering may be different a minute later. Anything else GitHub or Linear said stops it.
  const passing = said.refused === GATE_UNREAD || said.failed?.reason === GITHUB_UNREACHED || said.failed?.reason === PERMISSION_UNREAD;
  return passing ? wait(why) : stop(why);
}

/** One fix a merge waits on: what was done about it, or null while it still waits. "" when it only leaves the list. */
async function settle(deps: Deps, objects: ConditionalObjects, entry: Waiting): Promise<string | null> {
  const target = targetOf(entry.repo);
  if (!target) return "";
  const record = (await readTaggedConflict(objects, target, entry.pull))?.record ?? null;
  if (record === null || record.merge?.state !== "waiting") return "";
  const name = `${target.name}#${entry.pull}`;
  /** Changes it while it is still this fix, with its merge still waiting. Null when it is not. */
  const change = async (next: (now: ConflictRecord & { merge: MergeAfter }) => ConflictRecord | null) => {
    const changed = await changeConflict(deps, objects, target, entry.pull, (now) =>
      now.runId === record.runId && now.merge?.state === "waiting" ? next(now as ConflictRecord & { merge: MergeAfter }) : null,
    );
    return changed?.written ? changed.record : null;
  };

  if (record.state === "failed") {
    await change((now) => endedAs(now, now.error ?? "The fix failed, and nothing was pushed.", now.endedAt ?? deps.now()));
    return "";
  }
  if (record.state === "fixing") {
    const stopped = await whyItStopped(record, deps);
    if (stopped === null) return null;
    // Its result may have come in while ECS was asked: then it is looked at again next minute.
    const ended = await change((now) => (now.state === "fixing" ? endedAs(now, stopped, deps.now()) : null));
    return ended ? `the fix of ${name} stopped, so nothing was merged` : null;
  }

  let next = await afterFix(deps, objects, record, target);
  if (next.kind === "wait" && deps.now() - (record.endedAt ?? record.startedAt) > MERGE_GIVE_UP_MS) {
    next = stop(`It was not merged within an hour of the fix. ${next.note}`);
  }
  if (next.kind === "wait") {
    const note = next.note;
    if (record.merge.note !== note) await change((now) => ({ ...now, merge: { ...now.merge, note } }));
    return null;
  }
  const state = next.kind === "merged" ? "merged" : "stopped";
  const note = next.note;
  await change((now) => ({ ...now, merge: { ...now.merge, state, note, at: deps.now() } }));
  deps.webMemory.home = undefined;
  return next.kind === "merged" ? `merged ${name} after its conflicts were fixed` : `${name} was not merged after its fix: ${note}`;
}

/**
 * The tick's part: every fix a merge waits on is looked at, and what can be settled is. A fix
 * whose task stopped without a word is said to have failed; one whose commit is on the branch
 * is merged once its checks allow, or the merge stops and says why. One read of the bucket when
 * nothing waits. Never throws; what it did is said in a few words, or "" for nothing.
 */
export async function mergesAfterFixes(deps: Deps): Promise<string> {
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  try {
    const { list } = await readWaiting(objects);
    if (list.length === 0) return "";
    const done: Waiting[] = [];
    const said: string[] = [];
    for (const entry of list) {
      let settled: string | null;
      try {
        settled = await settle(deps, objects, entry);
      } catch (error) {
        // Looked at again next minute.
        deps.recent.note(AFTER, `${entry.repo}#${entry.pull} could not be looked at: ${safeReason(error)}`);
        continue;
      }
      if (settled === null) continue;
      done.push(entry);
      if (settled !== "") said.push(settled);
    }
    if (done.length > 0) {
      await dropWaiting(deps, objects, done);
      // A Merge pressed meanwhile on the same pull request may have kept a new fix whose merge
      // waits, its name already on the list this took off: it goes back on.
      for (const entry of done) {
        const target = targetOf(entry.repo);
        const now = target ? ((await readTaggedConflict(objects, target, entry.pull))?.record ?? null) : null;
        if (now?.merge?.state === "waiting") await addWaiting(deps, objects, entry);
      }
    }
    for (const line of said) deps.recent.note(AFTER, line);
    return said.join("; ");
  } catch (error) {
    deps.recent.note(AFTER, `failed: ${safeReason(error)}`);
    return "";
  }
}
