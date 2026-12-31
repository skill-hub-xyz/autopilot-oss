import { SECURITY_SAID, checkScan, type ScanStarted, type ScanTrigger } from "@autopilot/core";
import {
  DATA_FRESH_HOURS,
  LOST_SCANS_HOLD,
  READ_SUMMARY_BYTES,
  SECURITY_KEYS,
  dataAgeHours,
  emptyRepoSummary,
  isGathering,
  isGoing,
  readGatheringDoc,
  readSummaryDoc,
  toRepo,
  whenFor,
  type GatheringDoc,
  type KeptScan,
  type RepoSummary,
  type SeenRepository,
  type SummaryDoc,
  changedLostTasks,
} from "@autopilot/core/security";
import { UNREADABLE, type TaskSummary } from "@autopilot/connectors/aws";
import { TASK_ID } from "@autopilot/connectors/cloudwatch-logs";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, publicBaseUrl } from "../../http";
import { launchTask, type TaskOutcome } from "../../launch";
import type { Deps } from "../../ports";
import type { WebRoute } from "../route";
import { changeRepoSummary } from "./apply";
import type { TickStep } from "./hooks";
import { repositoriesSeen, repositoryNamed } from "./registry";
import { answering, changeDoc, readDoc, readManifest, readSettings, readSummary, refuse } from "./store";

/**
 * Starting a scan, and starting the gathering of the vulnerability data. The schedule (schedule.ts)
 * and the fix loop (fix-loop.ts) start scans through launchScan and nothing else.
 *
 * POST /api/security/scans  ScanRequest, answers ScanStarted
 *
 * A scan is of one repository at one commit: the head of the branch scans read, asked of
 * GitHub when the scan is started (deps.ui.security.head). One scan of a repository goes at a
 * time: the scan is claimed by setting `going` in the summary on the condition that none is
 * going (changeRepoSummary with isGoing), then the task is started (launchTask, kind "scan"),
 * and a task that could not be started gives the claim back. Every scan that starts also sees
 * to the data: when there is none, or it is older than DATA_FRESH_HOURS, and no gathering is
 * going, the gathering is started beside it (launchAdvisories). The match of kept packages at
 * its end brings in what the scan could not match yet.
 *
 * launchTask answers "busy" when Settings limits how many runs go at once and that many do. A
 * person is told so (SECURITY_SAID.slotsFull); the schedule tries again the next minute.
 *
 * No scan starts while LOST_SCANS_HOLD or more scans given up as lost have a task not known to
 * have stopped (SummaryDoc.lostTasks): a person is told so (SECURITY_SAID.lostStopping), and the
 * schedule waits. It is asked before GitHub is, and again in the claim's own write, so a tick that
 * gives up one more scan in between is seen. Once the tick has seen enough of them stop, scans
 * start again by themselves. The hold is about scans alone: the gathering and a pull request's
 * check start no scan task and are not held by it.
 *
 * The gathering is one at a time too. Whether one is going is kept at SECURITY_KEYS.gathering
 * (GatheringDoc): it is claimed there as a scan is in the summary (changeDoc with isGathering),
 * said to be over by the task's result, and lost after its time limit and a margin.
 */

/** What starting a scan needs. */
export interface ScanAsk {
  repository: SeenRepository;
  trigger: ScanTrigger;
  /** Who asked, by login. Null: nobody did. */
  by: string | null;
  /** The function's own address: where the worker calls back. */
  baseUrl: string;
}

/**
 * Why no scan was started, by the key of its SECURITY_SAID sentence: a caller tells them apart
 * by this, and says the sentence (`refused`) to a person.
 */
export type ScanRefusal = "scanning" | "slotsFull" | "nothingToScan" | "lostStopping";

/** A scan that was started, or why none was. */
export type ScanStart = { started: KeptScan } | { refused: string; reason: ScanRefusal };

const refused = (reason: ScanRefusal): ScanStart => ({ refused: SECURITY_SAID[reason], reason });

/** Said of a gathering that is going already. */
export const GATHERING_ALREADY = "the vulnerability data is being gathered already";

/** Said of a gathering that waits for the task of one given up as lost to stop. */
export const GATHERING_STOPPING = "the last gathering was lost and is still being stopped: it is tried again in a minute";

/** Said of a scan that a lost worker never reported. */
export const SCAN_LOST = "The scan never reported: its worker was lost. Scan again.";
/** Said of a gathering that a lost worker never reported. */
export const GATHERING_LOST = "The gathering never reported: its worker was lost.";

const iso = (at: number) => new Date(at).toISOString();

/** Whether every scan is held back: LOST_SCANS_HOLD or more lost scans have a task not known to have stopped. */
const held = (summary: Readonly<SummaryDoc>): boolean => (summary.lostTasks ?? []).length >= LOST_SCANS_HOLD;

/** The commit the branch scans read is at, with a token that reads the repository alone. */
async function headOf(deps: Deps, repository: SeenRepository): Promise<string | null> {
  try {
    const app = await deps.githubApp();
    const { token } = await app.createRepoToken(repository.installationId, repository.name, "read");
    return await deps.ui.security.head({ token, owner: repository.owner, name: repository.name, branch: repository.defaultBranch });
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }
}

/** Gives a claim back, when its task did not start. Only the claim this scan made. */
async function giveBack(deps: Deps, repository: SeenRepository, runId: string): Promise<void> {
  await changeRepoSummary(deps, repository.id, repository.fullName, (entry) =>
    entry.going?.runId === runId ? { ...entry, going: null } : "not this scan's claim",
  ).catch((error: unknown) =>
    deps.recent.note("security", `the claim of the scan of ${repository.fullName} was not given back: ${safeReason(error)}`),
  );
}

/**
 * Starts a scan of one repository, unless one is going. GitHub or AWS that cannot be asked
 * throws, as UpstreamError; a scan that may not start is refused in the contract's words.
 */
export async function launchScan(deps: Deps, ask: ScanAsk): Promise<ScanStart> {
  const { repository } = ask;
  // Before GitHub is asked: a scan that is going is said so at once.
  const summary = await readSummary(deps);
  const before = summary.repositories[String(repository.id)];
  if (before && isGoing(before.going, deps.now())) return refused("scanning");
  if (held(summary)) return refused("lostStopping");

  const commit = await headOf(deps, repository);
  if (commit === null) return refused("nothingToScan");

  const runId = deps.ui.security.randomHex(6);
  const scan: KeptScan = {
    runId,
    trigger: ask.trigger,
    by: ask.by,
    commit,
    startedAt: iso(deps.now()),
    endedAt: null,
    ok: null,
    detail: null,
    looked: [],
    data: null,
  };
  // The claim, with its trigger and its time, is written before the task is asked for: a caller
  // that fails half way and asks again sees the scan as going, and starts none. The hold is
  // asked again here, on every try of the write: a tick may have given up a scan since the read.
  let refusal: ScanRefusal | null = null;
  const claimed = await changeRepoSummary(deps, repository.id, repository.fullName, (entry, now, kept) => {
    refusal = isGoing(entry.going, now) ? "scanning" : held(kept) ? "lostStopping" : null;
    return refusal === null ? { ...entry, going: scan } : SECURITY_SAID[refusal];
  });
  if (typeof claimed === "string") return refused(refusal ?? "scanning");

  // The data first: a scan matches against what is kept, and the gathering brings in the rest.
  await ensureFreshData(deps, ask.baseUrl);

  let outcome: TaskOutcome;
  try {
    outcome = await launchTask({
      deps,
      claims: { v: 1, kind: "scan", runId, repo: repository.fullName, repoId: repository.id, commit },
      baseUrl: ask.baseUrl,
    });
  } catch (error) {
    await giveBack(deps, repository, runId);
    throw new UpstreamError("AWS", error);
  }
  if (outcome.outcome === "busy") {
    await giveBack(deps, repository, runId);
    return refused("slotsFull");
  }
  deps.recent.note("security", `started a scan of ${repository.fullName} at ${commit.slice(0, 7)}, ${runId}`);
  return { started: scan };
}

/** Starts the gathering of the vulnerability data, unless one is going. */
export async function launchAdvisories(
  deps: Deps,
  ask: { by: string | null; baseUrl: string },
): Promise<{ started: string } | { refused: string }> {
  // A gathering given up as lost may still be uploading a piece over the shared keys: the next
  // starts only once ECS says its task has stopped, or knows it no more (lostGatherings).
  const before = await readDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc);
  if (isGathering(before, deps.now())) return { refused: GATHERING_ALREADY };
  const checked = lostGatherings(before, deps.now());
  if (checked.length > 0 && (await stillRunning(deps, checked)) !== false) {
    deps.recent.note("security", `the gathering waits: the lost gathering ${checked.join(", ")}'s task is not known to have stopped`);
    return { refused: GATHERING_STOPPING };
  }

  const runId = deps.ui.security.randomHex(6);
  let stopping = false;
  const claim = await changeDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc, (doc): GatheringDoc | null => {
    if (isGathering(doc, deps.now())) return null;
    // One lost since ECS was asked has not been asked about.
    stopping = lostGatherings(doc, deps.now()).some((lost) => !checked.includes(lost));
    if (stopping) return null;
    return { ...doc, going: { runId, by: ask.by, startedAt: iso(deps.now()), endedAt: null, ok: null, summary: null } };
  });
  if (!claim.changed) return { refused: stopping ? GATHERING_STOPPING : GATHERING_ALREADY };

  const back = () =>
    changeDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc, (doc) => (doc.going?.runId === runId ? { ...doc, going: null } : null)).catch(
      (error: unknown) => deps.recent.note("security", `the gathering's claim was not given back: ${safeReason(error)}`),
    );
  let outcome: TaskOutcome;
  try {
    outcome = await launchTask({ deps, claims: { v: 1, kind: "advisories", runId }, baseUrl: ask.baseUrl });
  } catch (error) {
    await back();
    throw new UpstreamError("AWS", error);
  }
  if (outcome.outcome === "busy") {
    await back();
    return { refused: SECURITY_SAID.slotsFull };
  }
  deps.recent.note("security", `started gathering the vulnerability data, ${runId}`);
  return { started: runId };
}

/**
 * Sees that the data is fresh: with none, or older than DATA_FRESH_HOURS, the gathering is
 * started, unless one is going. It never fails: what goes wrong is noted, and the next scan or
 * the schedule tries again. Says whether a gathering was started.
 */
export async function ensureFreshData(deps: Deps, baseUrl: string): Promise<boolean> {
  try {
    const age = dataAgeHours(await readManifest(deps), deps.now());
    if (age !== null && age < DATA_FRESH_HOURS) return false;
    const started = await launchAdvisories(deps, { by: null, baseUrl });
    return "started" in started;
  } catch (error) {
    deps.recent.note("security", `the vulnerability data could not be gathered again: ${safeReason(error)}`);
    return false;
  }
}

/** The address the worker calls back on: this request's, else the one the function last learnt. */
function callbackOf(call: Parameters<WebRoute["handle"]>[0]): string | null {
  return publicBaseUrl(call.request, call.deps.publicBaseUrl) ?? call.deps.webMemory.callbackBase ?? null;
}

export const startScan: WebRoute["handle"] = (call) =>
  answering(async () => {
    const { deps } = call;
    const checked = checkScan(call.body);
    if (!checked.ok) return refuse(checked.why);
    const seen = await repositoriesSeen(deps);
    const repository = repositoryNamed(seen, checked.value.repo);
    if (!repository) return refuse(SECURITY_SAID.noRepo);
    const baseUrl = callbackOf(call);
    if (baseUrl === null) return refuse(SECURITY_SAID.noAddress);

    const start = await launchScan(deps, { repository, trigger: "person", by: call.who.login, baseUrl });
    if ("refused" in start) return refuse(start.refused);

    const [summary, settings] = await Promise.all([readSummary(deps), readSettings(deps)]);
    const now = deps.now();
    const entry = summary.repositories[String(repository.id)] ?? emptyRepoSummary(repository.fullName);
    // The scan is going: had the summary been read before its claim, it says so all the same.
    const shown: RepoSummary = isGoing(entry.going, now) ? entry : { ...entry, going: start.started };
    const repo = toRepo(repository, shown, whenFor(settings, repository.id), now);
    if (repo === null) return refuse(SECURITY_SAID.noRepo);
    return json(200, { repo } satisfies ScanStarted);
  });

/** The gatherings given up as lost whose task may still run: one going past its time, and the last when it was lost. */
function lostGatherings(doc: GatheringDoc, now: number): string[] {
  const lost: string[] = [];
  if (doc.going !== null && doc.going.endedAt === null && !isGathering(doc, now)) lost.push(doc.going.runId);
  if (doc.last !== null && doc.last.ok === false && doc.last.summary === GATHERING_LOST) lost.push(doc.last.runId);
  return lost;
}

/**
 * The scans given up as lost whose task may still run: those kept waiting for their task to
 * stop (SummaryDoc.lostTasks), and each repository's last scan, when it was lost.
 */
function lostScans(summary: SummaryDoc): string[] {
  const last = Object.values(summary.repositories)
    .map((entry) => entry.lastScan)
    .filter((scan): scan is KeptScan => scan !== null && scan.ok === false && scan.detail === SCAN_LOST)
    .map((scan) => scan.runId);
  return [...new Set([...(summary.lostTasks ?? []), ...last])];
}

/**
 * How ECS's list stands on one run's task: "running" when it lists it, and not as STOPPED;
 * "stopped" when it lists it as STOPPED, or lists it no more (it forgets one about an hour after
 * it stopped); null when it is not seen but a task ECS could not describe could be it.
 */
function taskOf(tasks: readonly TaskSummary[], runId: string): "running" | "stopped" | null {
  const its = tasks.filter((task) => task.runId === runId);
  if (its.some((task) => task.lastStatus !== "STOPPED")) return "running";
  if (its.length > 0) return "stopped";
  return tasks.some((task) => task.lastStatus === UNREADABLE) ? null : "stopped";
}

/**
 * Whether the task of any of these runs is not known to have stopped (taskOf). Null when ECS
 * cannot be asked, or none is seen running but one is not known to have stopped.
 */
async function stillRunning(deps: Deps, runIds: readonly string[]): Promise<boolean | null> {
  let tasks;
  try {
    tasks = await deps.launcher.recentTasks();
  } catch {
    return null;
  }
  const states = runIds.map((runId) => taskOf(tasks, runId));
  if (states.includes("running")) return true;
  return states.includes(null) ? null : false;
}

/**
 * Stops the ECS task of each scan or gathering given up as lost, while ECS still has it
 * running: a scanner or an upload that hangs would hold an agent slot for ever, and a lost
 * gathering's upload could land over the next one's pieces. What was given up is read from the
 * summary's list of lost scans (SummaryDoc.lostTasks), which keeps each until ECS says its task
 * has stopped or knows it no more, and from the gathering's record, which keeps a lost one until
 * the next gathering ends (and none starts before ECS says the lost one's task has stopped). So
 * a stop that could not be made is tried again the next minute. The task is found by its run id
 * among those ECS still knows, and stopped by the run page's own stop, which checks Autopilot's
 * tag and the run id first. Answers the lost scans known to have stopped (taskOf), null when ECS
 * could not be asked. It never fails: what goes wrong is noted.
 */
async function stopLostTasks(deps: Deps, lost: readonly { runId: string; what: string }[]): Promise<string[] | null> {
  if (lost.length === 0) return [];
  let tasks;
  try {
    tasks = await deps.launcher.recentTasks();
  } catch (error) {
    deps.recent.note("security", `the tasks of lost scans could not be listed to stop them: ${safeReason(error)}`);
    return null;
  }
  for (const { runId, what } of lost) {
    for (const task of tasks) {
      if (task.runId !== runId || task.lastStatus === "STOPPED" || !TASK_ID.test(task.taskId)) continue;
      try {
        const outcome = await deps.ui.runs.tasks.stopRun(task.taskId, runId, `The ${what} never reported and was given up as lost`);
        deps.recent.note("security", `the lost ${what} ${runId}'s task ${task.taskId}: ${outcome.kind}`);
      } catch (error) {
        deps.recent.note("security", `the lost ${what} ${runId}'s task ${task.taskId} could not be stopped: ${safeReason(error)}`);
      }
    }
  }
  return lost.filter(({ runId, what }) => what === "scan" && taskOf(tasks, runId) === "stopped").map(({ runId }) => runId);
}

/**
 * Changes the summary's list of lost scans waiting for their task to stop: adds those of `more`
 * it does not hold at its end, and takes `gone` out (changedLostTasks). None is ever taken out
 * but one known to have stopped. A lost scan is put on the list when it is settled, in the same
 * write, so a write here that fails loses nothing: the next tick takes out what has stopped.
 * It never fails.
 */
async function changeLostTasks(deps: Deps, more: readonly string[], gone: readonly string[]): Promise<void> {
  if (more.length === 0 && gone.length === 0) return;
  try {
    await changeDoc(
      deps,
      SECURITY_KEYS.summary,
      readSummaryDoc,
      (summary) => {
        const before = summary.lostTasks ?? [];
        const kept = changedLostTasks(before, more, gone);
        if (kept.length === before.length && kept.every((runId, at) => runId === before[at])) return null;
        const { lostTasks: _, ...rest } = summary;
        return kept.length > 0 ? { ...rest, lostTasks: kept } : rest;
      },
      { maxBytes: READ_SUMMARY_BYTES },
    );
  } catch (error) {
    deps.recent.note("security", `the list of lost scans could not be written: ${safeReason(error)}`);
  }
}

/** How many lost scans one tick settles. */
const SETTLE_AT_ONCE = 10;

/**
 * On the tick: a scan that was started and never reported (isGoing says it is lost) is said to
 * have failed in the summary, so its repository shows why and can be scanned again. A
 * gathering that never reported is said to have failed the same way. The task of each, if ECS
 * still has it running, is stopped (stopLostTasks), on this tick and on every one after it
 * until ECS says it has stopped. A lost scan's run id goes on the summary's list of lost scans
 * in the very write that says it failed: there is no moment when its task is named nowhere.
 */
export const settleLostScans: TickStep = async (deps) => {
  const now = deps.now();
  const summary = await readSummary(deps);
  const lost = Object.entries(summary.repositories)
    .filter(([, entry]) => entry.going !== null && entry.going.endedAt === null && !isGoing(entry.going, now))
    .slice(0, SETTLE_AT_ONCE);
  let settled = 0;
  // Every scan given up before, whose task may not have stopped yet (stopLostTasks).
  const stop: { runId: string; what: string }[] = lostScans(summary).map((runId) => ({ runId, what: "scan" }));
  for (const [id, entry] of lost) {
    const runId = entry.going!.runId;
    try {
      const at = deps.now();
      const changed = await changeDoc(
        deps,
        SECURITY_KEYS.summary,
        readSummaryDoc,
        (doc): SummaryDoc | null => {
          const kept = doc.repositories[id];
          const going: KeptScan | null = kept?.going ?? null;
          // isGoing is false for a scan that is lost: then it is over, and failed.
          if (!kept || going === null || going.runId !== runId || isGoing(kept.going, at)) return null;
          const lastScan: KeptScan = { ...going, endedAt: iso(at), ok: false, detail: SCAN_LOST };
          return {
            ...doc,
            at: iso(at),
            repositories: { ...doc.repositories, [id]: { ...kept, repo: entry.repo, going: null, lastScan } },
            lostTasks: changedLostTasks(doc.lostTasks ?? [], [runId], []),
          };
        },
        { maxBytes: READ_SUMMARY_BYTES },
      );
      if (changed.changed) {
        settled += 1;
        if (!stop.some((one) => one.runId === runId)) stop.push({ runId, what: "scan" });
        deps.recent.note("security", `the scan of ${entry.repo}, ${runId}, never reported and is said to have failed`);
      }
    } catch (error) {
      deps.recent.note("security", `the lost scan of ${entry.repo} was not settled: ${safeReason(error)}`);
    }
  }

  let gathering = false;
  const doc = await changeDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc, (kept): GatheringDoc | null => {
    const going = kept.going;
    if (going === null || going.endedAt !== null || isGathering(kept, now)) return null;
    return { ...kept, going: null, last: { ...going, endedAt: iso(now), ok: false, summary: GATHERING_LOST } };
  });
  if (doc.changed) {
    gathering = true;
    deps.recent.note("security", "the gathering of the vulnerability data never reported and is said to have failed");
  }
  for (const runId of lostGatherings(doc.doc, now)) stop.push({ runId, what: "gathering" });
  const stopped = await stopLostTasks(deps, stop);
  // Each lost scan whose task is not known to have stopped is kept on the list; one that is, leaves it.
  const scans = stop.filter((one) => one.what === "scan").map((one) => one.runId);
  await changeLostTasks(deps, scans.filter((runId) => !(stopped ?? []).includes(runId)), stopped ?? []);

  const said: string[] = [];
  if (settled > 0) said.push(`${settled} lost ${settled === 1 ? "scan" : "scans"} said to have failed`);
  if (gathering) said.push("a lost gathering said to have failed");
  return said.join("; ");
};
