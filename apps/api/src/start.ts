import { createHash } from "node:crypto";
import {
  TRIGGER_LABEL,
  branchName,
  isRecord,
  labelNewlyAdded,
  mapTitleToRepo,
  repoByKey,
  withoutLeadingTags,
  type RepoTarget,
} from "@autopilot/core";
import { firstOpenPart, readChain, type Chain } from "./chain";
import { safeReason } from "./errors";
import { backOnHold, goesOn, holdIfBlocked, pressedInAutopilot, waitsForOrder } from "./held";
import { claimPromise, isRestartDelivery } from "./restart";
import { askGitHub, pullKey, readPullLink } from "./home";
import { isFunctionUrl } from "./http";
import { launchCodeRun, launchPlanRun, type Launching, type StartOutcome } from "./launch";
import * as say from "./messages";
import type { Deps, StartJob } from "./ports";
import { readPause } from "./store";
import { alertStop, contactHere } from "./web/alerts/moments";

export { RUN_TOKEN_TTL_SECONDS, type StartOutcome } from "./launch";

/**
 * Lambda keeps a job it cannot deliver, for hours if it has to. A run that starts that late
 * surprises whoever labelled the ticket, and its token is already running out. Lambda's own
 * second and third tries come within about three minutes, so those still pass.
 */
const MAX_JOB_AGE_MS = 5 * 60_000;

/** How long to wait before asking Linear a second time for a ticket's notes. */
const NOTES_AGAIN_AFTER_MS = 1_000;

const stringsIn = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined;

/**
 * What a new request finds of the plan that is already on the ticket: the part to carry on
 * from (counted from 0), "waiting" when every part has its pull request and one is still
 * open, or "nothing" when there is nothing to build on and the ticket is planned again.
 *
 * A plan is carried on only when a part of it is done and what was done still stands.
 *
 * - Nothing done yet: planned again. The ticket may have been rewritten since.
 * - A pull request of the plan was closed without merging, or is gone: planned again. That
 *   is how a person throws a plan away, at any point.
 * - Every part done and nothing open any more: planned again, like a ticket with a prefix
 *   that is labelled a second time after its pull request was merged.
 */
async function whatIsLeft(chain: Chain, deps: Deps): Promise<number | "waiting" | "nothing"> {
  const open = firstOpenPart(chain);
  if (open === 0) return "nothing";
  const asks = chain.parts.flatMap((part) => {
    const ask = readPullLink(part.prUrl);
    return ask ? [ask] : [];
  });
  const pulls = await askGitHub(asks, deps);
  const states = asks.map((ask) => pulls.get(pullKey(ask))?.state);
  if (states.some((state) => state === undefined || state === "closed")) return "nothing";
  if (open !== null) return open;
  return states.includes("open") ? "waiting" : "nothing";
}

/**
 * The ticket's pull request a new run may add to, by number: the newest one Autopilot opened
 * for this ticket in this repository, as its notes say. It is only a candidate. The launcher
 * checks it on GitHub (open, opened by Autopilot, on the run's branch in this repository, not a
 * fork) before the run may push to it: see launchCodeRun.
 */
export function pullToContinue(said: readonly string[], target: RepoTarget): number | undefined {
  const notes = say.readNotes(said);
  for (let i = notes.length - 1; i >= 0; i--) {
    const note = notes[i];
    if (note?.kind !== "pr_opened") continue;
    const pull = readPullLink(note.prUrl);
    if (pull && pull.owner === target.owner && pull.name === target.name) return pull.number;
  }
  return undefined;
}

/**
 * Whether one of the pull requests Autopilot opened for the ticket is still open: a new run is
 * then a follow-up on it (changes asked for, a fix for failed checks or for a security finding),
 * work under way that no block in Linear holds. A failure to ask GitHub answers false.
 */
async function hasOpenPull(said: readonly string[], deps: Deps): Promise<boolean> {
  const asks = say.readNotes(said).flatMap((note) => {
    const ask = note?.kind === "pr_opened" ? readPullLink(note.prUrl) : null;
    return ask ? [ask] : [];
  });
  if (asks.length === 0) return false;
  const pulls = await askGitHub(asks, deps);
  return asks.some((ask) => pulls.get(pullKey(ask))?.state === "open");
}

export function parseStartJob(event: unknown): StartJob | null {
  if (!isRecord(event) || event.kind !== "start") return null;
  const candidate = event.candidate;
  if (!isRecord(candidate) || typeof candidate.issueId !== "string" || !candidate.issueId) {
    return null;
  }
  if (candidate.action !== "create" && candidate.action !== "update") return null;
  if (typeof event.deliveryId !== "string" || !event.deliveryId) return null;
  if (typeof event.baseUrl !== "string" || typeof event.receivedAt !== "number") return null;
  return {
    kind: "start",
    candidate: {
      issueId: candidate.issueId,
      action: candidate.action,
      previousLabelIds: stringsIn(candidate.previousLabelIds),
      currentLabelIds: stringsIn(candidate.currentLabelIds),
    },
    deliveryId: event.deliveryId,
    baseUrl: event.baseUrl,
    receivedAt: event.receivedAt,
    ...(event.release === true ? { release: true as const } : {}),
    ...(event.release === true && typeof event.claim === "string" && event.claim ? { claim: event.claim } : {}),
  };
}

/**
 * Decides whether a ticket starts a run, and starts it.
 *
 * The webhook body is not trusted for this: the ticket is read from Linear again. Until the
 * ticket is known to carry a newly added label, nothing is written anywhere. After that,
 * every reason for not starting is written on the ticket, because there are no logs.
 *
 * Lambda delivers a job at least once, so the same job can arrive twice. Everything a pass
 * writes on the ticket carries the run's id, and a pass that finds its id there stops.
 *
 * Which run starts depends on the title:
 *
 * - A title that begins with a repository's prefix pins the ticket to that repository: one
 *   coding run, as it has always been.
 * - Any other title leaves the choice to the code. A planning run reads the repositories
 *   and writes a plan on the ticket, and the plan's parts then run one after the other.
 * - When such a ticket already has a plan that stopped halfway (a part failed, or could not
 *   start), the label carries the plan on from that part instead of planning again. See
 *   whatIsLeft.
 * - When the ticket's pull request is still open (a person asked for changes), the run adds
 *   to that pull request instead of stopping at its branch: for a ticket with a prefix, and
 *   for a plan of one part. The launcher checks the pull request first.
 */
export async function runStartJob(event: unknown, deps: Deps): Promise<StartOutcome> {
  const job = parseStartJob(event);
  if (!job) return { outcome: "ignored", reason: "malformed job" };
  if (!isFunctionUrl(job.baseUrl) && job.baseUrl !== deps.publicBaseUrl) {
    return { outcome: "ignored", reason: "unexpected callback address" };
  }

  const linear = await deps.linear();
  const issue = await linear.getIssue(job.candidate.issueId);
  if (!issue) return { outcome: "ignored", reason: "the ticket was not found" };
  if (issue.teamKey !== deps.env.teamKey) {
    return { outcome: "ignored", reason: "the ticket is in another team" };
  }
  const label = issue.labels.find((l) => l.name.trim().toLowerCase() === TRIGGER_LABEL);
  if (!label) return { outcome: "ignored", reason: "the ticket does not carry the label" };
  if (!labelNewlyAdded(job.candidate, label.id)) {
    return { outcome: "ignored", reason: "this event did not add the label" };
  }

  // The id depends only on the delivery, so the same delivery gives the same id: a pass that
  // finds it on the ticket stops, and ECS is sent the very same request and starts no
  // second task.
  const digest = createHash("sha256").update(`${job.deliveryId}\n${issue.id}`).digest("hex");
  const runId = digest.slice(0, 12);

  // A comment that cannot be posted must not hide the outcome it describes.
  // A start that was refused, or could not be made, waits on a person: they are alerted, once (moments.ts).
  const comment = async (body: string) => {
    const posted = await linear.createComment(issue.id, body).then(
      () => true,
      () => false,
    );
    if (posted) await alertStop(deps, { ticketKey: issue.identifier, comment: body }, contactHere(deps, job.baseUrl));
  };

  // A promised restart: claimed before anything is read or done, so that it is either started
  // here or said not to come by the tick (watch.ts), never both. Claimed before the notes are
  // read: a note the tick wrote while it held the claim is then among them. Refused, another has
  // it, and says what came of it; or the bucket failed, and the tick hands the promise over again
  // the next minute. Either way nothing is written here.
  if (isRestartDelivery(job.deliveryId) && !(await claimPromise(deps, runId))) {
    return { outcome: "ignored", reason: `run ${runId}: its restart is being started or settled elsewhere` };
  }

  // The ticket's notes are all Autopilot remembers: whether this request was handled
  // before, whether a run is under way, where a plan stands. Without them nothing starts.
  let said: string[];
  try {
    said = await linear.commentBodies(issue.id).catch(async () => {
      // Most failures of one call are gone a moment later.
      await deps.sleep(NOTES_AGAIN_AFTER_MS);
      return await linear.commentBodies(issue.id);
    });
  } catch (error) {
    const reason = `Linear did not hand over this ticket's comments, and without them Autopilot cannot tell what it has already done here.\n\n${safeReason(error)}`;
    await comment(say.couldNotStartComment(runId, reason));
    return { outcome: "failed", reason };
  }
  if (said.some((body) => say.mentionsRun(body, runId))) {
    return { outcome: "ignored", reason: `run ${runId} was already handled` };
  }
  // A ticket a person started over: what it is and where it goes next is read from that note on.
  const fresh = say.sinceStartOver(said);
  const rejected = async (reason: string, body: string): Promise<StartOutcome> => {
    await comment(body);
    return { outcome: "rejected", reason };
  };

  const age = deps.now() - job.receivedAt;
  if (age > MAX_JOB_AGE_MS) {
    return await rejected("the job arrived late", say.lateComment(runId, Math.round(age / 60_000)));
  }

  // Sent into a batch (batches.ts): its start is the batch's to give, once their order is known,
  // by letting go of its hold. A record that cannot be read starts nothing: it may hold it. Once
  // it was let go, work that goes on, a person's press in Autopilot and a start made later are no
  // longer the batch's (held.ts). A start over's note counts as a press: read from all the notes.
  if (job.release !== true) {
    let ordered: boolean;
    try {
      ordered = await waitsForOrder(deps, issue.id, { receivedAt: job.receivedAt, goesOn: goesOn(job.deliveryId, fresh), pressed: pressedInAutopilot(said) });
    } catch (error) {
      deps.recent.note("start job", `whether ${issue.identifier} waits for its batch could not be read: ${safeReason(error)}`);
      return await rejected("its hold could not be read", say.holdUnknownComment(runId));
    }
    if (ordered) return { outcome: "rejected", reason: "held: it waits for its batch's order" };
  }

  // Linear has the ticket as blocked by one whose change is not in yet: it is held, and starts
  // by itself once that is (held.ts). Not a ticket that was let go, nor work that goes on.
  if (job.release !== true && !goesOn(job.deliveryId, fresh)) {
    const held = await holdIfBlocked(deps, issue, { kind: "start", baseUrl: job.baseUrl }, "start job", () => hasOpenPull(fresh, deps));
    if (held !== null) return { outcome: "rejected", reason: held };
  }

  // A person paused Autopilot in the web app. A switch that cannot be read counts as on:
  // a run that was told not to start must not start because a read failed.
  let paused: boolean;
  try {
    paused = (await readPause(deps.ui.store)).paused;
  } catch (error) {
    deps.recent.note("start job", `the pause switch could not be read: ${safeReason(error)}`);
    return await rejected("the pause switch could not be read", say.pauseUnknownComment(runId));
  }
  if (paused) {
    // A held ticket that was let go waits its turn again, unsaid, as it did before (held.ts).
    if (job.claim && (await backOnHold(deps, issue.id, job.claim, "paused"))) return { outcome: "rejected", reason: "Autopilot is paused: held again" };
    return await rejected("Autopilot is paused", say.pausedComment(runId));
  }

  const at: Launching = {
    deps,
    issue,
    said: fresh,
    all: said,
    runId,
    baseUrl: job.baseUrl,
    issuedAt: job.receivedAt,
    comment: async (body) => void (await comment(body)),
    ...(job.claim ? { waitTurn: (turn, token) => backOnHold(deps, issue.id, job.claim!, turn, token) } : {}),
    // Should its person have no Claude token yet, it waits for it and starts by itself (held.ts).
    holdAs: { kind: "start", baseUrl: job.baseUrl },
    // The label was read seconds ago, before the notes and the plan were: a person may have
    // taken the ticket off Autopilot since (features.ts, dropTicket). A read that fails throws,
    // and the ticket is told the run could not start.
    stillWanted: async () => {
      const now = await linear.getIssue(issue.id);
      return now?.labels.some((l) => l.name.trim().toLowerCase() === TRIGGER_LABEL) ? null : "the ticket no longer carries the label";
    },
  };

  try {
    const mapped = mapTitleToRepo(issue.title);
    if (mapped) {
      const branch = branchName(issue.identifier, mapped.rest);
      return await launchCodeRun(at, mapped.target, branch, undefined, pullToContinue(fresh, mapped.target));
    }

    // From here on the notes decide: the plan is among them, and how far it got.
    const { runTokenKey } = await deps.secrets();
    const chain = readChain(fresh, runTokenKey, issue.id);
    const left = chain ? await whatIsLeft(chain, deps) : "nothing";
    if (left === "waiting") {
      // A plan of one part has one pull request, so a new request can only be about that
      // one: the run adds to it. With several parts it is not known which one is meant.
      const only = chain && chain.parts.length === 1 ? repoByKey(chain.record.plan.parts[0]!.repo) : undefined;
      const open = chain ? readPullLink(chain.parts[0]?.prUrl) : null;
      if (chain && only && open && open.owner === only.owner && open.name === only.name) {
        return await launchCodeRun(
          at,
          only,
          branchName(issue.identifier, withoutLeadingTags(issue.title)),
          { scope: { runId: chain.record.runId, chain: runId, part: 0 }, of: 1 },
          open.number,
        );
      }
      return await rejected("the plan's pull requests are waiting", say.planWaitingComment(runId));
    }
    const target =
      chain && typeof left === "number" ? repoByKey(chain.record.plan.parts[left]!.repo) : undefined;
    if (chain && typeof left === "number" && target) {
      return await launchCodeRun(
        at,
        target,
        branchName(issue.identifier, withoutLeadingTags(issue.title)),
        {
          scope: { runId: chain.record.runId, chain: runId, part: left },
          of: chain.parts.length,
        },
      );
    }
    return await launchPlanRun(at);
  } catch (error) {
    const reason = safeReason(error);
    await comment(say.couldNotStartComment(runId, reason));
    return { outcome: "failed", reason };
  }
}
