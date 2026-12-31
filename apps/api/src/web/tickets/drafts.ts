import { randomBytes } from "node:crypto";
import {
  repositories,
  RUN_ID,
  redact,
  repoByKey,
  repoFullName,
  type DraftStarted,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { TASK_MINUTES, launchTask, type TaskOutcome } from "../../launch";
import type { Deps, LauncherPort } from "../../ports";
import { CLOSED } from "../../send";
import type { WebCall } from "../route";
import { refuseOthers } from "../team/mine";
import { askedIt, refuseDraft } from "../team/run-door";
import type { DraftObjects } from "./port";
import {
  AGAIN,
  DRAFT_BUSY,
  DraftBusy,
  NO_BUCKET,
  changeDraft,
  createDraft,
  oneLine,
  readDraft,
  readDraftRequest,
  readTaggedDraft,
  replaceDraft,
  stateOf,
  untilWritten,
  type AskedDraft,
  type DraftRecord,
  type DraftTicket,
} from "./record";

/**
 * Draft the ticket: a short worker task that reads the repositories and writes nothing. It
 * starts on a person's click and on nothing else, because it runs on the Claude subscription.
 * Pausing Autopilot does not stop it: pause holds back runs, and a draft changes nothing.
 *
 * The page names each draft it asks for, and the name is the task's id. So a request sent
 * again is the same draft: it is answered with the draft that is there, and ECS, which keeps
 * one task per id, never starts a second task for it. Only a draft that never got a task, for
 * every agent slot was in use, starts afresh.
 *
 * Two requests for one draft may come at the same moment: a double click, or two tabs. Each
 * write names what it found, so only one of them writes the draft and asks for its task. The
 * other finds the draft changed, reads it again, and follows it as the first left it.
 */

export const BUSY = "every agent slot is in use";

/** The draft was asked for by somebody else under the same id. */
export const TAKEN = "that draft is somebody else's";

/** A draft task that has not reported by then has stopped, whatever ECS says. */
const GIVE_UP_MS = (TASK_MINUTES.draft + 5) * 60_000;

/**
 * How long after a draft was asked for its task may be asked for again, when nobody knows
 * whether the first ask started it: a task started then still ends before the draft is given
 * up. ECS still holds the first ask's client token by then, so it starts no second task.
 */
const ASK_AGAIN_MS = 4 * 60_000;

/**
 * How long a request may still be asking ECS for a draft's task after it wrote the draft: longer
 * than the function may run (60 seconds). A mark older than that was left by a request that
 * stopped, and no longer holds another back.
 */
const LAUNCH_MS = 90_000;

const STARTING = "POST /api/drafts";

export async function startDraft({ request, body, who, deps }: WebCall): Promise<HttpResponse> {
  const team = deps.env.teamKey;
  const asked = readDraftRequest(body, team);
  if (typeof asked === "string") return json(400, { error: asked });
  // A draft from a ticket reads all of it: another person's ticket is refused, as the door refuses
  // it on the ticket's own routes (team/mine.ts).
  if (asked.ticketKey !== null) {
    const refused = await refuseOthers({ who, deps }, asked.ticketKey);
    if (refused) return refused;
  }
  const objects = deps.ui.tickets.drafts;
  if (!objects) return json(409, { error: NO_BUCKET });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(500, { error: "this function cannot tell its own address" });

  // Set once a write of this request found the draft written by another request meanwhile.
  let raced = false;
  try {
    return await untilWritten(deps, async () => {
      let kept;
      try {
        kept = await readTaggedDraft(objects, asked.draftId);
      } catch (error) {
        deps.recent.note(STARTING, `the draft could not be read: ${safeReason(error)}`);
        return json(502, { error: "upstream", connector: "AWS" });
      }

      if (kept === null) {
        const record = await newDraft(asked, who, deps);
        if ("statusCode" in record) return record;
        // The task reads this as its input, so it is kept before the task is asked for.
        let created: boolean;
        try {
          created = await createDraft(objects, record);
        } catch (error) {
          deps.recent.note(STARTING, `the draft was not kept: ${safeReason(error)}`);
          return json(502, { error: "upstream", connector: "AWS" });
        }
        if (created) return await launch(record, { first: true, baseUrl, objects, deps });
        raced = true;
        return AGAIN;
      }

      // Sent again: the draft that is there, and the page follows it. Its person's alone (an
      // admin's too): by their account's id, which a renamed account keeps, else by login.
      const record = kept.record;
      if (!(await askedIt({ who, deps }, record))) return json(409, { error: TAKEN });
      // Every agent slot was in use when it was asked for, and no task started: it starts now.
      if (record.unstarted) {
        const again: DraftRecord = {
          ...record,
          state: "drafting",
          startedAt: deps.now(),
          launching: true,
          unstarted: undefined,
          error: undefined,
          endedAt: undefined,
        };
        let replaced: boolean;
        try {
          replaced = await replaceDraft(objects, kept, again);
        } catch (error) {
          deps.recent.note(STARTING, `the draft was not kept: ${safeReason(error)}`);
          return json(502, { error: "upstream", connector: "AWS" });
        }
        if (replaced) return await launch(again, { first: true, baseUrl, objects, deps });
        raced = true;
        return AGAIN;
      }
      // Its task is asked for once more only when the first ask ended with nobody knowing
      // whether ECS started it. Never while another request is still asking, or by one that
      // met another at work on the draft: that request asks, and only it counts the slots.
      const launching = record.launching === true && deps.now() - record.startedAt < LAUNCH_MS;
      const unsure =
        !raced &&
        !launching &&
        record.state === "drafting" &&
        !record.taskArn &&
        deps.now() - record.startedAt < ASK_AGAIN_MS;
      if (!unsure) return json(200, { draftId: record.id } satisfies DraftStarted);
      return await launch(record, { first: false, baseUrl, objects, deps });
    });
  } catch (error) {
    if (!(error instanceof DraftBusy)) throw error;
    deps.recent.note(STARTING, `draft ${asked.draftId} kept changing while it was asked for`);
    return json(409, { error: DRAFT_BUSY });
  }
}

/** A new draft's record, with the ticket it starts from. An answer when that ticket will not do. */
async function newDraft(asked: AskedDraft, by: { login: string; id: number }, deps: Deps): Promise<DraftRecord | HttpResponse> {
  const team = deps.env.teamKey;
  let ticket: DraftTicket | null = null;
  if (asked.ticketKey !== null) {
    let found;
    try {
      found = await (await deps.ui.tickets.linear()).ticket(asked.ticketKey);
    } catch (error) {
      deps.recent.note(STARTING, `Linear failed: ${safeReason(error)}`);
      return json(502, { error: "upstream", connector: "Linear" });
    }
    if (!found || found.trashed || found.teamKey !== team) return json(404, { error: "no such ticket" });
    if (found.archived || CLOSED.includes(found.stateType)) return json(409, { error: "the ticket is closed" });
    // A credential pasted into the ticket goes no further: not into the bucket, not to the task.
    ticket = {
      id: found.id,
      key: found.identifier,
      title: redact(found.title),
      description: redact(found.description),
      url: found.url,
      stateType: found.stateType,
      children: found.children,
    };
  }

  const repos = asked.repos.length > 0 ? asked.repos : repositories().map((target) => target.key);
  return {
    v: 1,
    id: asked.draftId,
    state: "drafting",
    by: by.login,
    byId: by.id,
    salt: randomBytes(16).toString("hex"),
    startedAt: deps.now(),
    launching: true,
    request: {
      // The person's own words, masked when the request was checked.
      text: asked.text,
      figmaUrl: asked.figmaUrl,
      repos,
      picked: asked.repos.length > 0,
      ticket,
    },
  };
}

/**
 * Asks ECS for the draft's task, under a client token that the draft's id fixes. A `first` ask
 * waits for a free agent slot. An ask again does not: the slot in use may be the draft's own
 * task, and under the same token ECS hands that very task back rather than start another.
 */
async function launch(
  record: DraftRecord,
  how: { first: boolean; baseUrl: string; objects: DraftObjects; deps: Deps },
): Promise<HttpResponse> {
  const { deps, objects } = how;
  let started: TaskOutcome;
  try {
    started = await launchTask({
      deps: how.first ? deps : { ...deps, launcher: countingNone(deps.launcher) },
      claims: {
        v: 1,
        kind: "draft",
        runId: record.id,
        repos: record.request.repos.flatMap((key) => {
          const target = repoByKey(key);
          return target ? [repoFullName(target)] : [];
        }),
      },
      baseUrl: how.baseUrl,
    });
  } catch (error) {
    // Whether ECS started the task is not known, so the draft is left as it is: a task that
    // runs reports to it, and the same request sent again asks ECS once more, which cannot
    // start a second task under the same token. This ask is over, so that one may ask.
    deps.recent.note(STARTING, `whether the draft task started is not known: ${safeReason(error)}`);
    await changeDraft(deps, objects, record.id, (now) =>
      now.launching ? { ...now, launching: undefined } : null,
    ).catch((cause: unknown) => deps.recent.note(STARTING, `the draft's ask was not marked over: ${safeReason(cause)}`));
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (started.outcome === "busy") {
    // Nothing started. The draft says so, and the same request sent again starts it afresh.
    if (how.first) {
      const error = `Every agent slot was in use: ${started.running} of ${started.limit}.`;
      const ended = { state: "failed", error, endedAt: deps.now(), unstarted: true, launching: undefined } as const;
      await changeDraft(deps, objects, record.id, (now) =>
        now.state === "drafting" && !now.taskArn ? { ...now, ...ended } : null,
      ).catch((cause: unknown) => deps.recent.note(STARTING, `the draft's end was not kept: ${safeReason(cause)}`));
    }
    return json(409, { error: BUSY, running: started.running, limit: started.limit });
  }

  // With the task's id, a look at the draft can tell a task that stopped from one at work. A
  // draft that has moved on is left as it is: its task may have reported already.
  const taskArn = started.taskArn;
  await changeDraft(deps, objects, record.id, (now) =>
    now.state === "drafting" && (now.taskArn !== taskArn || now.launching)
      ? { ...now, taskArn, launching: undefined }
      : null,
  ).catch((error: unknown) => deps.recent.note(STARTING, `the task's id was not kept: ${safeReason(error)}`));
  deps.recent.note(STARTING, `${record.by} ${how.first ? "started" : "asked again for"} draft ${record.id}`);
  return json(200, { draftId: record.id } satisfies DraftStarted);
}

/** The launcher, but that it counts no task as running: an ask no slot check may hold back. */
function countingNone(launcher: LauncherPort): LauncherPort {
  return {
    countRunning: async () => 0,
    findForIssue: (issueKey) => launcher.findForIssue(issueKey),
    launch: (input) => launcher.launch(input),
    describe: (taskArn) => launcher.describe(taskArn),
    recentTasks: () => launcher.recentTasks(),
  };
}

/** GET /api/drafts/:id: the draft's person's, and the admins' (team/run-door.ts). */
export async function showDraft(call: WebCall): Promise<HttpResponse> {
  const { params, deps } = call;
  const objects = deps.ui.tickets.drafts;
  if (!objects) return json(409, { error: NO_BUCKET });
  const id = params.id ?? "";
  if (!RUN_ID.test(id)) return json(404, { error: "no such draft" });
  let record: DraftRecord | null;
  try {
    record = await readDraft(objects, id);
  } catch (error) {
    deps.recent.note("GET /api/drafts/:id", `the draft could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!record) return json(404, { error: "no such draft" });
  const refused = await refuseDraft(call, record);
  if (refused) return refused;

  if (record.state === "drafting") {
    const stopped = await whyItStopped(record, deps);
    if (stopped !== null) {
      // Its result may have come in while ECS was asked.
      const again = await readDraft(objects, id).catch(() => record);
      if (!again || again.state === "drafting") return json(200, stateOf(record, deps.now(), stopped));
      record = again;
    }
  }
  return json(200, stateOf(record, deps.now()));
}

/** Why a draft that has not reported is over, or null while its task may still report. */
async function whyItStopped(record: DraftRecord, deps: Deps): Promise<string | null> {
  const plain = "The draft task stopped without a result.";
  if (deps.now() - record.startedAt > GIVE_UP_MS) return plain;
  if (!record.taskArn) return null;
  const state = await deps.launcher.describe(record.taskArn).catch(() => null);
  if (state?.lastStatus !== "STOPPED") return null;
  const why = oneLine(state.containerReason || state.stoppedReason || "").slice(0, 200);
  return why ? `The draft task stopped without a result: ${why}` : plain;
}
