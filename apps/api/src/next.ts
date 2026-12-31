import {
  RUN_ID,
  TRIGGER_LABEL,
  branchName,
  isRecord,
  partRun,
  repoByKey,
  repoFullName,
  withoutLeadingTags,
} from "@autopilot/core";
import { readChain } from "./chain";
import { safeReason } from "./errors";
import { backOnHold, holdIfBlocked } from "./held";
import { isFunctionUrl } from "./http";
import { launchCodeRun, type Launching, type StartOutcome } from "./launch";
import * as say from "./messages";
import type { Deps, NextJob } from "./ports";
import { alertStop, contactHere } from "./web/alerts/moments";

/**
 * A part starts within seconds of the part before it reporting. A job that turns up much
 * later than that is not started: by then a person may have taken the ticket over.
 */
const MAX_NEXT_AGE_MS = 15 * 60_000;

export function parseNextJob(event: unknown): NextJob | null {
  if (!isRecord(event) || event.kind !== "next") return null;
  const { issueId, planRunId, chain, part, baseUrl, receivedAt } = event;
  if (typeof issueId !== "string" || !issueId) return null;
  if (typeof planRunId !== "string" || !RUN_ID.test(planRunId)) return null;
  if (typeof chain !== "string" || !RUN_ID.test(chain)) return null;
  if (typeof part !== "number" || !Number.isInteger(part) || part < 0) return null;
  if (typeof baseUrl !== "string" || typeof receivedAt !== "number") return null;
  const claim = event.release === true && typeof event.claim === "string" && event.claim ? { claim: event.claim } : {};
  return { kind: "next", issueId, planRunId, chain, part, baseUrl, receivedAt, ...(event.release === true ? { release: true as const } : {}), ...claim };
}

/**
 * Starts one part of a plan: the first part once the plan is on the ticket, and each later
 * part once the one before it has its pull request.
 *
 * The job says only which part of which plan. What the part is comes from the plan on the
 * ticket, and whether it may start comes from the ticket's notes: every part before it must
 * be done, and this one must not be.
 *
 * Like a start job, this one can arrive twice. The part's run has a fixed id, so a second
 * pass finds that id on the ticket and stops, and ECS would refuse a second task anyway.
 */
export async function runNextJob(event: unknown, deps: Deps): Promise<StartOutcome> {
  const job = parseNextJob(event);
  if (!job) return { outcome: "ignored", reason: "malformed job" };
  if (!isFunctionUrl(job.baseUrl) && job.baseUrl !== deps.publicBaseUrl) {
    return { outcome: "ignored", reason: "unexpected callback address" };
  }

  const linear = await deps.linear();
  const issue = await linear.getIssue(job.issueId);
  if (!issue) return { outcome: "ignored", reason: "the ticket was not found" };
  if (issue.teamKey !== deps.env.teamKey) {
    return { outcome: "ignored", reason: "the ticket is in another team" };
  }

  // Unlike a start job, this one cannot go on without the ticket's notes: the plan is there.
  const said = await linear.commentBodies(issue.id);
  const { runTokenKey } = await deps.secrets();
  // A plan from before the ticket was started over is over: its parts are not started.
  const chain = readChain(say.sinceStartOver(said), runTokenKey, issue.id, job.planRunId);
  if (!chain) return { outcome: "ignored", reason: "the plan is not the ticket's newest" };
  const part = chain.record.plan.parts[job.part];
  const target = part ? repoByKey(part.repo) : undefined;
  if (!part || !target) return { outcome: "ignored", reason: "the plan has no such part" };

  const { runId } = partRun(job.chain, job.part, issue.id);
  if (said.some((body) => say.mentionsRun(body, runId))) {
    return { outcome: "ignored", reason: `run ${runId} was already handled` };
  }
  if (chain.parts[job.part]!.done) {
    return { outcome: "ignored", reason: "that part is already done" };
  }
  if (chain.parts.slice(0, job.part).some((earlier) => !earlier.done)) {
    return { outcome: "ignored", reason: "a part before it is not done" };
  }

  const place = { part: job.part + 1, of: chain.parts.length, repo: repoFullName(target) };
  // A start that was refused, or could not be made, waits on a person: they are alerted, once (moments.ts).
  const comment = async (body: string) => {
    const posted = await linear.createComment(issue.id, body).then(
      () => true,
      () => false,
    );
    if (posted) await alertStop(deps, { ticketKey: issue.identifier, comment: body }, contactHere(deps, job.baseUrl));
  };
  const rejected = async (reason: string, body: string): Promise<StartOutcome> => {
    await comment(say.forPart(body, place));
    return { outcome: "rejected", reason };
  };

  // Taking the label off is how a person stops a plan between two parts.
  if (!issue.labels.some((label) => label.name.trim().toLowerCase() === TRIGGER_LABEL)) {
    return await rejected("the ticket no longer carries the label", say.labelGoneComment(runId));
  }
  const age = deps.now() - job.receivedAt;
  if (age > MAX_NEXT_AGE_MS) {
    return await rejected("the job arrived late", say.lateComment(runId, Math.round(age / 60_000)));
  }

  // A block added in Linear since the plan began holds the part too (held.ts).
  const start = { kind: "next" as const, planRunId: job.planRunId, chain: job.chain, part: job.part, baseUrl: job.baseUrl };
  if (job.release !== true) {
    const held = await holdIfBlocked(deps, issue, start, "next part job");
    if (held !== null) return { outcome: "rejected", reason: held };
  }

  const at: Launching = {
    deps,
    issue,
    said: say.sinceStartOver(said),
    all: said,
    runId,
    baseUrl: job.baseUrl,
    // The token's hour and a half counts from when this part was handed on: the parts
    // before took theirs. Not from now, so that a job that arrives twice sends ECS the very
    // same request, and gets the same task.
    issuedAt: job.receivedAt,
    comment: async (body) => void (await comment(body)),
    ...(job.claim ? { waitTurn: (turn, token) => backOnHold(deps, issue.id, job.claim!, turn, token) } : {}),
    // Should its person have no Claude token yet, the part waits for it and goes on by itself.
    holdAs: start,
  };
  try {
    return await launchCodeRun(
      at,
      target,
      branchName(issue.identifier, withoutLeadingTags(issue.title)),
      {
        scope: { runId: chain.record.runId, chain: job.chain, part: job.part },
        of: chain.parts.length,
      },
    );
  } catch (error) {
    const reason = safeReason(error);
    await comment(say.forPart(say.couldNotStartComment(runId, reason), place));
    return { outcome: "failed", reason };
  }
}
