import {
  COMMIT_SHA,
  RUN_EXPLAINED_PATH_CHARS,
  isRecord,
  redact,
  repoFullName,
  type CodeClaims,
  type FixExplanation,
  type RepoTarget,
} from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import type { Deps } from "../ports";
import { EXPLAIN_BUSY, EXPLAIN_NO_BUCKET, putExplanation, type ExplainRecord } from "../web/development/explanations";
import { DraftBusy } from "../web/tickets/record";
import { clean, readReport } from "./explain";

/**
 * POST /runs/explanation: a coding run hands in its own explanation of its pull request, written
 * by its session as the last step before the pull request, or says why it wrote none (the
 * worker's steps/explain.ts). It is kept where the ticket's page reads explanations, as one a
 * person asked for is (web/development/explanations.ts), for the commit the run pushed: the page
 * finds it written, and offers its button only when the run wrote none.
 *
 * Nothing is asked of GitHub here. The run is the pull request's author: it names the number of
 * the one it opened, as its result does, or of the one it adds to, which its token carries. The
 * files it names come from the runner's own git, checked there against what the pull request
 * changes. Every text was written by an agent, so each is cut to its limit and cleaned of
 * anything shaped like a credential, as an explain task's is (tasks/explain.ts).
 *
 * It takes the place of whatever was kept for the pull request: an older explanation, or one a
 * person asked for meanwhile, whose task then finds its ask over.
 *
 * 200 once kept; 400 when it cannot be read, or the explanation has a shape that cannot be used
 * (the page is then told so); 403 when the run adds to another pull request; 409 with nowhere to
 * keep it; 502 and 503 when the bucket could not be written, which the worker tries again.
 */
export async function keepRunExplanation(
  claims: CodeClaims,
  target: RepoTarget,
  body: unknown,
  deps: Deps,
): Promise<HttpResponse> {
  const told = readTold(body);
  if (typeof told === "string") return json(400, { error: told });
  // A run that adds to a pull request speaks of that one alone: the launcher checked it.
  if (claims.continues !== undefined && claims.continues !== told.pull) {
    return json(403, { error: "this run adds to another pull request" });
  }
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: EXPLAIN_NO_BUCKET });

  const now = deps.now();
  const said = saidOf(body, told.headSha, now);
  const name = `${claims.repo}#${told.pull}`;
  try {
    await putExplanation(deps, objects, target, told.pull, (was) => {
      // With none of its own, the one written before stays in view, as when a task fails.
      const explanation = said.explanation ?? was?.explanation;
      return {
        v: 1,
        repo: repoFullName(target),
        pull: told.pull,
        state: said.explanation ? "ready" : "failed",
        runId: claims.runId,
        by: `run ${claims.runId}`,
        headSha: told.headSha,
        startedAt: now,
        endedAt: now,
        ...(said.error === undefined ? {} : { error: said.error }),
        // The ticket's words are what a task is told (tasks/explain.ts): a run needs none, and
        // the next ask writes them afresh.
        ticket: was?.ticket.key === claims.issueKey ? was.ticket : { key: claims.issueKey, title: "", description: "" },
        ...(explanation ? { explanation } : {}),
      };
    });
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(KEEPING, `the explanation of ${name} was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: EXPLAIN_BUSY }) : json(502, { error: "the explanation could not be kept" });
  }
  deps.recent.note(KEEPING, `${name} at ${told.headSha.slice(0, 7)}, by run ${claims.runId}: ${said.note}`);
  return said.refused === undefined ? json(200, { ok: true }) : json(400, { error: said.refused });
}

const KEEPING = "POST /runs/explanation";

/** Which pull request and which commit the run speaks of, checked. A string says what is wrong. */
function readTold(body: unknown): { pull: number; headSha: string } | string {
  if (!isRecord(body)) return "the explanation must be an object";
  const { pull, headSha } = body;
  if (typeof pull !== "number" || !Number.isInteger(pull) || pull < 1 || pull > 999_999_999) {
    return "name the pull request";
  }
  if (typeof headSha !== "string" || !COMMIT_SHA.test(headSha)) return "name the commit that was pushed";
  return { pull, headSha };
}

/** A file's name the page may show: one line, of a sane length, with nothing shaped like a credential. */
const isPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value !== "" &&
  value.length <= RUN_EXPLAINED_PATH_CHARS &&
  !/[\u0000-\u001f\u007f]/.test(value) &&
  redact(value) === value;

/**
 * What the run's word does to the pull request's explanation: the explanation to keep, or why
 * there is none (`error`), what is noted, and, when it cannot be used, what the run is told.
 */
function saidOf(
  body: unknown,
  headSha: string,
  now: number,
): { explanation?: FixExplanation; error?: string; note: string; refused?: string } {
  if (isRecord(body) && body.status === "failed") {
    const why = typeof body.summary === "string" ? clean(body.summary, 600) : "";
    return {
      error: why ? `The run did not explain its fix. ${why}` : "The run did not explain its fix.",
      note: "the run wrote no explanation",
    };
  }
  // The runner has checked each file against the pull request's own changes: here a name only
  // has to be one the page can show.
  const files = isRecord(body) && isRecord(body.explanation) && Array.isArray(body.explanation.files) ? body.explanation.files : [];
  const named = (files as unknown[]).flatMap((file) => (isRecord(file) && isPath(file.path) ? [file.path] : []));
  const read = readReport(body, named);
  if (typeof read === "string") {
    return {
      error: `The run's explanation came back in a shape that cannot be used: ${read}.`,
      note: `the run's explanation was refused: ${read}`,
      refused: read,
    };
  }
  return {
    explanation: { headSha, at: new Date(now).toISOString(), ...read },
    note: `the run's explanation is kept, ${read.files.length} files`,
  };
}
