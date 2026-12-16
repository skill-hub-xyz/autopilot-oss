import { randomBytes } from "node:crypto";
import {
  head,
  isRecord,
  redact,
  repoFullName,
  type FeatureExplanations,
  type FixExplanation,
  type PullExplanation,
  type RepoTarget,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { addSecurityChecks } from "../security/pull-card";
import { UpstreamError } from "../../home";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { TASK_MINUTES, launchTask, type TaskOutcome } from "../../launch";
import type { Deps } from "../../ports";
import { moveStamp } from "../../stamp";
import { readPause } from "../../store";
import type { WebCall } from "../route";
import { runLimit } from "../settings/runs-at-once";
import type { ConditionalObjects } from "../settings/lease";
import { AGAIN, DraftBusy, oneLine, plainText, untilWritten } from "../tickets/record";
import { targetOf } from "./facts";
import { featurePulls, type FeaturePullRead } from "./features";

/**
 * The fix, explained: Claude reads one of a ticket's pull requests at its head commit and says,
 * in plain words, what was wrong, how the change fixes it, and what each file does, for Feature
 * detail to show before the diff.
 *
 * A coding run writes the explanation of its own pull request, as its last step before it opens
 * it or adds to it, and hands it in itself (tasks/run-explanation.ts): the page finds it written.
 * For any other pull request it is a short worker task that writes nothing (tasks/explain.ts).
 *
 * Written once, kept, then only read: stored where the page reads it, and served with that read.
 * The ticket page's own read (GET /api/features/:key) serves each pull request's explanation, and
 * for an open or merged one with nothing kept, starts its task then and answers that it is being
 * written: the page shows the text when the task's report moves the change stamp. No other read
 * starts one: not Home, not Development's lists, not GET .../explanations. It is bounded:
 * EXPLAIN_AT_ONCE of a ticket's at a time, the rest in turn; none while Autopilot is paused or
 * every agent slot is in use; a try by itself that fails is tried once more after AUTO_RETRY_MS,
 * then waits for a person's press. One that is kept, even of an older commit, is never written
 * again by itself: the page marks it as written before the latest commit, and Explain again is a
 * person's. A person's press (POST) starts one at any time.
 *
 * Each pull request has one object in the bucket, `config/explanations/<owner>/<name>/<number>.json`:
 * the explanation asked for last, and the last one written, with the head commit each is of. It
 * is kept in config/, which S3 does not empty, so the explanation of a pull request merged long
 * ago is still there; drafts/ is emptied after 7 days. Every write names the version it read,
 * as a draft's do (tickets/record.ts): two reads or clicks at the same moment, on any copies of
 * the function, start one task, and a task that reports late cannot undo a newer ask.
 */

export const EXPLAIN_NO_BUCKET = "Autopilot has no bucket to keep explanations in yet";

/** Every try found the explanation changed meanwhile by something else. */
export const EXPLAIN_BUSY = "the explanation is busy with another change";

export interface ExplainRecord {
  v: 1;
  /** owner/name, as Autopilot names the repository. */
  repo: string;
  pull: number;
  state: "explaining" | "ready" | "failed";
  /**
   * The task asked for last: its id. Only that task may hand in an explanation. Or the coding
   * run that handed in its own, which nobody asked for: then no task is under way.
   */
  runId: string;
  /** Who asked for it last: a person's login, AUTO_BY when the ticket's page read started it, or "run <id>" for a coding run's own. */
  by: string;
  /** The head commit asked about: the pull request's head when it was asked for, then the one its task read. */
  headSha: string;
  /** ms */
  startedAt: number;
  endedAt?: number;
  /** The task, once ECS has started it. */
  taskArn?: string;
  /** Why the last one asked for was not written. */
  error?: string;
  /** The ticket, as Linear had it when the explanation was asked for, masked: the task is told it. */
  ticket: { key: string; title: string; description: string };
  /** Every file the diff handed to the task changes: set when it reads its input, until it reports. */
  paths?: string[];
  /** The last explanation written. A new one asked for leaves it here until that one is written. */
  explanation?: FixExplanation;
  /** The ask was started by the ticket page's read, with nobody pressing: which try by itself it is, from 1. */
  auto?: number;
  /** ms: the next try by itself may start from then, when it is sooner than AUTO_RETRY_MS after the last. */
  retryAt?: number;
}

/** Who asked, for an explanation the ticket page's read started. */
export const AUTO_BY = "Autopilot";

/** How many of one ticket's explanations its page's read keeps going at once. The rest follow in turn. */
export const EXPLAIN_AT_ONCE = 2;

/** Tries by itself for one pull request: the first, and one more. Then a person presses. */
export const AUTO_TRIES = 2;

/** How long after a try by itself failed the next may start. */
export const AUTO_RETRY_MS = 15 * 60_000;

/** A try by itself that found every slot taken just as it started counts for nothing, and waits this long. */
const BUSY_RETRY_MS = 60_000;

/** What a pull request waits on before its explanation starts by itself, as the page says it. */
export const WAITS_PAUSED = "Autopilot is paused. Claude writes it once Autopilot is resumed.";
export const WAITS_BUSY = "Every agent slot is in use. Claude writes it when one is free.";
export const WAITS_TURN = "Claude writes it after the ticket's other pull requests.";

/** Where a pull request's explanation is kept. */
export const explainKey = (target: Pick<RepoTarget, "owner" | "name">, pull: number) =>
  `config/explanations/${target.owner}/${target.name}/${pull}.json`;

/** How much of the ticket's description the task is told. */
const TICKET_TEXT = 8_000;

/** An explain task that has not reported by then has stopped, whatever ECS says. */
export const EXPLAIN_GIVE_UP_MS = (TASK_MINUTES.explain + 5) * 60_000;

/**
 * A request asks ECS for the task just after it marks the explanation as asked for. One with no
 * task this long after was left by a request that stopped: longer than the function may run.
 */
const LAUNCH_MS = 90_000;

const iso = (ms: number) => new Date(ms).toISOString();

export interface TaggedExplanation {
  record: ExplainRecord;
  etag: string;
}

/** Null when none was ever asked for. Throws when the bucket cannot be read. */
export async function readTaggedExplanation(
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
): Promise<TaggedExplanation | null> {
  const read = await objects.getJsonTagged(explainKey(target, pull));
  if (read === null || read.value === null || read.value === undefined) return null;
  if (!isExplainRecord(read.value, repoFullName(target), pull)) {
    throw new Error(`the explanation of ${repoFullName(target)}#${pull} cannot be read`);
  }
  return { record: read.value, etag: read.etag };
}

/**
 * Writes `next` where `read` was found: only when there was nothing there and still is not, or
 * over the version read when it is still that version. False when something else wrote first.
 */
async function writeExplanation(
  objects: ConditionalObjects,
  target: RepoTarget,
  read: TaggedExplanation | null,
  next: ExplainRecord,
): Promise<boolean> {
  const condition = read === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: read.etag };
  return (await objects.putJsonIf(explainKey(target, next.pull), next, condition)) !== null;
}

/**
 * Changes a pull request's explanation. `change` gets it as it is and gives the record to write
 * over it, or null to leave it. When the write finds it changed meanwhile, it is read again and
 * `change` made on it again. Null when there is none. Throws DraftBusy when it kept changing, and
 * whatever the bucket throws.
 */
export async function changeExplanation(
  deps: Pick<Deps, "sleep">,
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
  change: (record: ExplainRecord) => ExplainRecord | null,
): Promise<{ record: ExplainRecord; written: boolean } | null> {
  return await untilWritten(deps, async () => {
    const read = await readTaggedExplanation(objects, target, pull);
    if (read === null) return null;
    const next = change(read.record);
    if (next === null) return { record: read.record, written: false };
    return (await writeExplanation(objects, target, read, next)) ? { record: next, written: true } : AGAIN;
  });
}

/**
 * Writes a pull request's explanation whatever stands there: `make` gets what is kept, or null
 * when nothing is, and gives the record to keep. For a coding run's own explanation, which no
 * ask comes before (tasks/run-explanation.ts). Throws DraftBusy when it kept changing, and
 * whatever the bucket throws.
 */
export async function putExplanation(
  deps: Pick<Deps, "sleep">,
  objects: ConditionalObjects,
  target: RepoTarget,
  pull: number,
  make: (kept: ExplainRecord | null) => ExplainRecord,
): Promise<ExplainRecord> {
  return await untilWritten(deps, async () => {
    const read = await readTaggedExplanation(objects, target, pull);
    const next = make(read?.record ?? null);
    return (await writeExplanation(objects, target, read, next)) ? next : AGAIN;
  });
}

const isText = (value: unknown): value is string => typeof value === "string";

function isExplainRecord(value: unknown, repo: string, pull: number): value is ExplainRecord {
  return (
    isRecord(value) &&
    value.v === 1 &&
    value.repo === repo &&
    value.pull === pull &&
    (value.state === "explaining" || value.state === "ready" || value.state === "failed") &&
    isText(value.runId) &&
    isText(value.headSha) &&
    typeof value.startedAt === "number" &&
    isRecord(value.ticket) &&
    isText(value.ticket.key) &&
    isText(value.ticket.title) &&
    isText(value.ticket.description) &&
    (value.explanation === undefined || isRecord(value.explanation))
  );
}

/** Why an explanation still marked as asked for is over, or null while its task may still report. */
export async function whyItStopped(record: ExplainRecord, deps: Deps): Promise<string | null> {
  if (record.state !== "explaining") return null;
  const plain = "The task stopped without an explanation.";
  const age = deps.now() - record.startedAt;
  if (age > EXPLAIN_GIVE_UP_MS) return plain;
  if (!record.taskArn) return age > LAUNCH_MS ? "The task did not start." : null;
  const state = await deps.launcher.describe(record.taskArn).catch(() => null);
  if (state?.lastStatus !== "STOPPED") return null;
  const why = oneLine(state.containerReason || state.stoppedReason || "").slice(0, 200);
  return why ? `The task stopped without an explanation: ${why}` : plain;
}

/** Where one pull request's explanation stands, as the page sees it. `stopped` says why one still asked for is over. */
function shownOf(
  found: FeaturePullRead,
  record: ExplainRecord | null,
  stopped: string | null = null,
  more: { waits?: string; retryAt?: number } = {},
): PullExplanation {
  const { repo, pull, detail } = found;
  const state = record === null ? "none" : stopped !== null ? "failed" : record.state;
  return {
    repo,
    pull: { repo: pull.repo, number: detail.number, url: detail.url, state: detail.state },
    headSha: detail.headSha,
    state,
    explanation: record?.explanation ?? null,
    error: state === "failed" ? (stopped ?? record?.error ?? "The explanation failed.") : null,
    startedAt: record === null ? null : iso(record.startedAt),
    ...(more.waits !== undefined ? { waits: more.waits } : {}),
    ...(more.retryAt !== undefined ? { retryAt: iso(more.retryAt) } : {}),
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

/** One pull request's explanation as it is kept now, with its version: what a start writes over. */
interface Standing {
  found: FeaturePullRead;
  target: RepoTarget | undefined;
  read: TaggedExplanation | null;
  /** Why one still asked for is over: its task stopped without a word. Null while it may report. */
  stopped: string | null;
}

/** Where one pull request's explanation stands now: a task that stopped without a word counts as failed. Throws UpstreamError. */
async function standingOf(found: FeaturePullRead, objects: ConditionalObjects, deps: Deps): Promise<Standing> {
  const target = targetOf(found.pull.repo);
  if (!target) return { found, target, read: null, stopped: null };
  let read = await inBucket(() => readTaggedExplanation(objects, target, found.detail.number));
  let stopped: string | null = null;
  if (read?.record.state === "explaining") {
    stopped = await whyItStopped(read.record, deps);
    if (stopped !== null) {
      // Its result may have come in while ECS was asked, or another ask may have started.
      const asked = read.record;
      const again = await readTaggedExplanation(objects, target, found.detail.number).catch(() => null);
      if (again !== null && (again.record.state !== "explaining" || again.record.runId !== asked.runId)) {
        read = again;
        stopped = null;
      }
    }
  }
  return { found, target, read, stopped };
}

async function standing(found: FeaturePullRead, objects: ConditionalObjects, deps: Deps): Promise<PullExplanation> {
  const at = await standingOf(found, objects, deps);
  const when = nextTry(at, deps.now());
  return shownOf(found, at.read?.record ?? null, at.stopped, when !== null && when > deps.now() ? { retryAt: when } : {});
}

/**
 * When a try by itself may start for this pull request, or null when none ever will. One starts
 * only for a pull request that is open or merged and has no explanation kept, and only when
 * nobody asked, or the last ask was a try by itself that failed with tries left. A person's ask
 * that failed waits for a person; one written, of whatever commit, is never written by itself.
 */
function nextTry({ found, target, read, stopped }: Standing, now: number): number | null {
  if (!target || found.detail.state === "closed") return null;
  const record = read?.record ?? null;
  if (record === null) return now;
  if (record.explanation) return null;
  const over = record.state === "failed" || stopped !== null;
  if (!over || record.auto === undefined || record.auto >= AUTO_TRIES) return null;
  return record.retryAt ?? (record.endedAt ?? record.startedAt) + AUTO_RETRY_MS;
}

/** The ticket, as the task is told it, masked: a credential pasted into it goes no further. */
function ticketOf(key: string, issue: { title: string; description: string | null }): ExplainRecord["ticket"] {
  return {
    key,
    title: redact(oneLine(issue.title)),
    description: head(redact(plainText(issue.description ?? "")).trim(), TICKET_TEXT),
  };
}

const PAGE = "GET /api/features/:key";

/**
 * The fix, explained, for the ticket's page: where each pull request's explanation stands, in
 * the rows' order. With `start`, the page's own read, it also starts the explanation of each open
 * or merged pull request that has none kept (nextTry): at most EXPLAIN_AT_ONCE of the ticket's at
 * a time, in the rows' order, none while Autopilot is paused (or it cannot be read whether it
 * is) or every agent slot is in use, and none for a pull request in whose repository a run of
 * the ticket is at work: the run writes its own. The start is claimed with one conditional write
 * before ECS is asked, so two reads at once, on any copies of the function, start one task. Each
 * one waiting says why. The read never waits for a task: the answer says it is being written.
 *
 * Throws UpstreamError("AWS") when the bucket cannot be read.
 */
export async function pageExplanations(
  feature: { key: string; issue: { title: string; description: string | null } },
  pulls: readonly FeaturePullRead[],
  deps: Deps,
  start: { baseUrl: string | null; atWork: ReadonlySet<string> } | null,
): Promise<FeatureExplanations> {
  const objects = deps.ui.development.writes;
  // Each pull request's security check rides along: the Security check card reads it here.
  const body = async (shown: PullExplanation[]): Promise<FeatureExplanations> => {
    await addSecurityChecks(deps, pulls, shown);
    return { key: feature.key, pulls: shown, canExplain: objects !== null, generatedAt: iso(deps.now()) };
  };
  if (!objects) return await body(pulls.map((found) => shownOf(found, null)));
  const all = await Promise.all(pulls.map((found) => standingOf(found, objects, deps)));
  const now = deps.now();
  const tries = all.map((at) => nextTry(at, now));
  const shown = all.map((at, index) => {
    const when = tries[index] ?? null;
    return shownOf(at.found, at.read?.record ?? null, at.stopped, when !== null && when > now ? { retryAt: when } : {});
  });
  if (start === null || start.baseUrl === null) return await body(shown);

  // Due now, in the rows' order. A run at work in the repository writes its own.
  const due = all.flatMap((at, index) => {
    const when = tries[index] ?? null;
    return when !== null && when <= now && !start.atWork.has(at.found.repo) ? [index] : [];
  });
  if (due.length === 0) return await body(shown);
  const going = all.filter((at) => at.read?.record.state === "explaining" && at.stopped === null).length;
  let room = Math.max(0, EXPLAIN_AT_ONCE - going);
  let waits = room === 0 ? WAITS_TURN : null;
  if (waits === null) waits = await whyNotNow(deps);
  if (waits === null) {
    const free = await freeSlots(deps);
    if (free <= 0) waits = WAITS_BUSY;
    else room = Math.min(room, free);
  }

  let started = false;
  for (const index of due) {
    const at = all[index]!;
    if (waits !== null || room <= 0) {
      shown[index] = { ...shown[index]!, waits: waits ?? WAITS_TURN };
      continue;
    }
    room--;
    const now2 = await startByItself(at, feature, objects, start.baseUrl, deps);
    if (now2.started) started = true;
    shown[index] = now2.shown;
  }
  if (started) await moveStamp(deps);
  return await body(shown);
}

/** Why nothing may start by itself now: Autopilot is paused, or it cannot be read whether it is. Null when it may. */
async function whyNotNow(deps: Deps): Promise<string | null> {
  try {
    return (await readPause(deps.ui.store)).paused ? WAITS_PAUSED : null;
  } catch (error) {
    deps.recent.note(PAGE, `whether Autopilot is paused could not be read, so no explanation started: ${safeReason(error)}`);
    return WAITS_PAUSED;
  }
}

/** How many more tasks may start now under Runs at once. None when ECS or the limit cannot be read. */
async function freeSlots(deps: Deps): Promise<number> {
  try {
    const limit = await runLimit(deps, "task");
    if (limit === null) return Number.POSITIVE_INFINITY;
    return limit - (await deps.launcher.countRunning());
  } catch (error) {
    deps.recent.note(PAGE, `the agent slots could not be counted, so no explanation started: ${safeReason(error)}`);
    return 0;
  }
}

/**
 * Claims the start with one conditional write over the version read, then asks ECS. When another
 * read or a press wrote first, it starts nothing and shows what that one wrote.
 */
async function startByItself(
  at: Standing,
  feature: { key: string; issue: { title: string; description: string | null } },
  objects: ConditionalObjects,
  baseUrl: string,
  deps: Deps,
): Promise<{ started: boolean; shown: PullExplanation }> {
  const { found, read } = at;
  const target = at.target!;
  const kept = read?.record ?? null;
  const next: ExplainRecord = {
    v: 1,
    repo: repoFullName(target),
    pull: found.detail.number,
    state: "explaining",
    runId: randomBytes(6).toString("hex"),
    by: AUTO_BY,
    headSha: found.detail.headSha,
    startedAt: deps.now(),
    ticket: ticketOf(feature.key, feature.issue),
    auto: (kept?.auto ?? 0) + 1,
  };
  let written: boolean;
  try {
    written = await writeExplanation(objects, target, read, next);
  } catch (error) {
    deps.recent.note(PAGE, `the explanation of ${next.repo}#${next.pull} was not started: ${safeReason(error)}`);
    return { started: false, shown: shownOf(found, kept, at.stopped) };
  }
  if (!written) {
    // Another read, on this copy of the function or another, or a press: theirs stands.
    const now = await readTaggedExplanation(objects, target, next.pull).catch(() => null);
    return { started: false, shown: shownOf(found, now?.record ?? kept, now === null ? at.stopped : null) };
  }
  const outcome = await launch(next, { target, objects, baseUrl, deps, where: PAGE });
  deps.recent.note(
    PAGE,
    outcome.kind === "started"
      ? `the ticket's page started Claude's explanation of ${next.repo}#${next.pull}, try ${next.auto}`
      : `the explanation of ${next.repo}#${next.pull} did not start: ${outcome.kind === "busy" ? "every agent slot was in use" : "AWS did not answer"}`,
  );
  return { started: true, shown: shownOf(found, outcome.record) };
}

/**
 * GET /api/features/:key/explanations: where the explanation of each of the ticket's pull
 * requests stands, in the order Feature detail's rows show them. Nothing is started here: only
 * the ticket's page's own read starts one (featureDetail).
 */
export async function featureExplanations(key: string, deps: Deps): Promise<HttpResponse> {
  const feature = await featurePulls(key, deps);
  if (!feature) return json(404, { error: "no such ticket" });
  return json(200, await pageExplanations(feature, feature.pulls, deps, null));
}

const STARTING = "POST /api/features/:key/explanations";

/** POST's body, checked: one pull request of a repository Autopilot works on, and whether a page from before asks by itself. */
function readExplainRequest(body: unknown): { target: RepoTarget; number: number; byItself: boolean; again: boolean } | string {
  const asked = isRecord(body) ? body : {};
  const target = typeof asked.repo === "string" ? targetOf(asked.repo) : undefined;
  const { number, byItself = false, again = false } = asked;
  if (!target || typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 999_999_999) {
    return "name a pull request";
  }
  // Anything but yes or no is refused: read as a press, it could start what only a person may.
  if (typeof byItself !== "boolean" || typeof again !== "boolean") return "name a pull request";
  return { target, number, byItself, again: again && !byItself };
}

/**
 * POST /api/features/:key/explanations, body { repo: "owner/name", number }: a person asks
 * Claude to explain one of the ticket's pull requests, any of them: open, merged, closed, or made
 * by an earlier run.
 *
 * Starts nothing while one is under way, or when the one written is of the pull request's head
 * commit already: it answers where that one stands. With `again`, a person's Explain again, one
 * written of the head commit is written afresh. Otherwise it keeps the ask, then starts the
 * task; one started at the same moment by another click finds the ask kept and follows it.
 *
 * With `byItself`, sent by a page from before the page's read started explanations itself, it
 * starts nothing and answers where the explanation stands.
 *
 * 200 with the pull request's PullExplanation; 400 when no pull request is named; 404 when the
 * ticket or the pull request is not there; 409 when there is nowhere to keep it, or every agent
 * slot is taken ({ error: "busy", running, limit }); 502 when Linear, GitHub or AWS could not be
 * asked.
 */
export async function explainPull({ request, params, body, who, deps }: WebCall): Promise<HttpResponse> {
  const asked = readExplainRequest(body);
  if (typeof asked === "string") return json(400, { error: asked });
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: EXPLAIN_NO_BUCKET });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(500, { error: "this function cannot tell its own address" });
  const feature = await featurePulls(params.key ?? "", deps);
  if (!feature) return json(404, { error: "no such ticket" });
  const name = repoFullName(asked.target).toLowerCase();
  const found = feature.pulls.find((each) => each.pull.repo.toLowerCase() === name && each.detail.number === asked.number);
  if (!found) return json(404, { error: "the ticket has no such pull request" });
  if (asked.byItself) return json(200, await standing(found, objects, deps));
  const ticket = ticketOf(feature.key, feature.issue);

  try {
    return await untilWritten(deps, async () => {
      let read: TaggedExplanation | null;
      try {
        read = await readTaggedExplanation(objects, asked.target, asked.number);
      } catch (error) {
        deps.recent.note(STARTING, `the explanation could not be read: ${safeReason(error)}`);
        return json(502, { error: "upstream", connector: "AWS" });
      }
      const kept = read?.record ?? null;
      // A second click, or another tab: the one under way, or the one written of this commit.
      if (kept?.state === "explaining" && (await whyItStopped(kept, deps)) === null) return json(200, shownOf(found, kept));
      if (!asked.again && kept?.state === "ready" && kept.explanation?.headSha === found.detail.headSha) {
        return json(200, shownOf(found, kept));
      }

      const next: ExplainRecord = {
        v: 1,
        repo: repoFullName(asked.target),
        pull: asked.number,
        state: "explaining",
        runId: randomBytes(6).toString("hex"),
        by: who.login,
        headSha: found.detail.headSha,
        startedAt: deps.now(),
        ticket,
        ...(kept?.explanation ? { explanation: kept.explanation } : {}),
      };
      let written: boolean;
      try {
        written = await writeExplanation(objects, asked.target, read, next);
      } catch (error) {
        deps.recent.note(STARTING, `the explanation was not kept: ${safeReason(error)}`);
        return json(502, { error: "upstream", connector: "AWS" });
      }
      if (!written) return AGAIN;
      const outcome = await launch(next, { target: asked.target, objects, baseUrl, deps, where: STARTING });
      if (outcome.kind === "aws") return json(502, { error: "upstream", connector: "AWS" });
      if (outcome.kind === "busy") return json(409, { error: "busy", running: outcome.running, limit: outcome.limit });
      deps.recent.note(STARTING, `${next.by} asked Claude to explain ${next.repo}#${next.pull}`);
      return json(200, shownOf(found, outcome.record));
    });
  } catch (error) {
    if (!(error instanceof DraftBusy)) throw error;
    deps.recent.note(STARTING, `the explanation of ${asked.target.name}#${asked.number} kept changing while it was asked for`);
    return json(409, { error: EXPLAIN_BUSY });
  }
}

type Launched =
  | { kind: "started"; record: ExplainRecord }
  | { kind: "busy"; running: number; limit: number; record: ExplainRecord }
  | { kind: "aws"; record: ExplainRecord };

/**
 * Asks ECS for the explanation's task. When none starts, the explanation says why at once, and
 * a click starts it afresh; a task that started after all finds its ask over, and stops. A try
 * by itself that found every slot taken counts for nothing, and is tried again a minute on.
 */
async function launch(
  record: ExplainRecord,
  how: { target: RepoTarget; objects: ConditionalObjects; baseUrl: string; deps: Deps; where: string },
): Promise<Launched> {
  const { deps, objects, target, where } = how;
  const mine = (now: ExplainRecord) => now.runId === record.runId && now.state === "explaining";
  const end = async (error: string, busy = false): Promise<ExplainRecord> => {
    const over = (now: ExplainRecord): ExplainRecord => ({
      ...now,
      state: "failed",
      error,
      endedAt: deps.now(),
      ...(busy && now.auto !== undefined ? { auto: now.auto - 1, retryAt: deps.now() + BUSY_RETRY_MS } : {}),
    });
    const kept = await changeExplanation(deps, objects, target, record.pull, (now) => (mine(now) ? over(now) : null)).catch(
      (cause: unknown) => {
        deps.recent.note(where, `the explanation's end was not kept: ${safeReason(cause)}`);
        return null;
      },
    );
    return kept?.record ?? over(record);
  };

  let started: TaskOutcome;
  try {
    started = await launchTask({
      deps,
      claims: { v: 1, kind: "explain", runId: record.runId, repo: record.repo, pull: record.pull },
      baseUrl: how.baseUrl,
    });
  } catch (error) {
    deps.recent.note(where, `the explain task could not be started: ${safeReason(error)}`);
    return { kind: "aws", record: await end("The task could not be started: AWS did not answer.") };
  }
  if (started.outcome === "busy") {
    const ended = await end(`Every agent slot was in use: ${started.running} of ${started.limit}.`, true);
    return { kind: "busy", running: started.running, limit: started.limit, record: ended };
  }

  // With the task's id, a look can tell a task that stopped from one at work.
  const taskArn = started.taskArn;
  const kept = await changeExplanation(deps, objects, target, record.pull, (now) =>
    mine(now) && now.taskArn !== taskArn ? { ...now, taskArn } : null,
  ).catch((error: unknown) => {
    deps.recent.note(where, `the task's id was not kept: ${safeReason(error)}`);
    return null;
  });
  return { kind: "started", record: kept?.record ?? { ...record, taskArn } };
}
