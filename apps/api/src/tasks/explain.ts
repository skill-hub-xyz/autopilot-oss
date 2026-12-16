import {
  EXPLAIN_LIMITS,
  repositories,
  head,
  isRecord,
  redact,
  repoFullName,
  type ExplainClaims,
  type ExplainInput,
  type FixExplained,
  type FixExplanation,
  type RepoTarget,
} from "@autopilot/core";
import type { PullInfo } from "@autopilot/connectors/github-pulls";
import { HttpError } from "@autopilot/connectors/http";
import { safeReason } from "../errors";
import { keepTaskUsage } from "../usage-rollup";
import { json, type HttpResponse } from "../http";
import { filesOfDiff, pullDiffText } from "../web/development/diff";
import {
  EXPLAIN_BUSY,
  EXPLAIN_NO_BUCKET,
  changeExplanation,
  readTaggedExplanation,
  type ExplainRecord,
} from "../web/development/explanations";
import { readerOf } from "../web/development/facts";
import { DraftBusy, oneLine, plainText } from "../web/tickets/record";
import type { TaskCall } from "./index";

/** The most of a diff Claude is shown, as Codex is. A larger one is cut, and Claude is told. */
export const MAX_EXPLAIN_DIFF = 200_000;

/**
 * The fix, explained: the worker's calls to the control function.
 *
 * The task is handed the pull request as text, with a token that reads its one repository and
 * nothing else; it clones the head commit with that and pushes nothing. It keeps no transcript.
 * What it reports was written by an agent that read the ticket, the pull request and the code,
 * so every text is checked, cut to its limit and cleaned of anything shaped like a credential,
 * and a file it names counts only when the diff changes it.
 */
export async function handleExplainTask(call: TaskCall<ExplainClaims>): Promise<HttpResponse> {
  const target = repositories().find((t) => repoFullName(t) === call.claims.repo);
  if (!target) return json(403, { error: "unknown repository" });
  switch (call.route) {
    case "/runs/input":
      return await explainInput(call, target);
    case "/runs/result":
      return await explainResult(call, target);
    case "/runs/token":
      return json(403, { error: "an explanation pushes nothing" });
    case "/runs/upload":
      return json(404, { error: "an explanation keeps no transcript" });
  }
}

const INPUT = "explain input";
const RESULT = "explain result";
const OVER = "the explanation is over";

/** The bucket and the explanation the token names, or the answer when there is none to work on. */
async function recordFor(
  { claims, deps }: TaskCall<ExplainClaims>,
  target: RepoTarget,
  what: string,
): Promise<ExplainRecord | HttpResponse> {
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: EXPLAIN_NO_BUCKET });
  try {
    const read = await readTaggedExplanation(objects, target, claims.pull);
    return read?.record ?? json(404, { error: "no such explanation" });
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(what, `the explanation could not be read: ${safeReason(error)}`);
    return json(502, { error: "the explanation could not be read" });
  }
}

const isResponse = (value: ExplainRecord | HttpResponse): value is HttpResponse => "statusCode" in value;

/** The task the token names is the one asked for last, and it has not reported. */
const isAsked = (record: ExplainRecord, runId: string) => record.runId === runId && record.state === "explaining";

/**
 * Changes the explanation, when it is still the one this task was asked for. Null when it is not:
 * a newer ask replaced it, or the task reported already. Throws what the bucket throws.
 */
async function changeAsked(
  call: TaskCall<ExplainClaims>,
  target: RepoTarget,
  change: (record: ExplainRecord) => ExplainRecord,
): Promise<ExplainRecord | null> {
  const { claims, deps } = call;
  const changed = await changeExplanation(deps, deps.ui.development.writes!, target, claims.pull, (now) =>
    isAsked(now, claims.runId) ? change(now) : null,
  );
  return changed?.written ? changed.record : null;
}

/**
 * GitHub answered, and said no: a refusal, which a new try would only meet again. Not one of its
 * own failures (5xx), nor a call it asks to be made later (408, 429): those may be tried again.
 */
const gitHubRefused = (error: unknown): error is HttpError =>
  error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;

/** The task cannot go on: the explanation says why at once, instead of when the task gives up. */
async function refuse(call: TaskCall<ExplainClaims>, target: RepoTarget, why: string): Promise<HttpResponse> {
  const { deps } = call;
  await changeAsked(call, target, (now) => ({
    ...now,
    state: "failed",
    error: `The pull request could not be read: ${why}.`,
    endedAt: deps.now(),
    paths: undefined,
  })).catch(() => undefined);
  deps.recent.note(INPUT, `refused the explanation of ${call.claims.repo}#${call.claims.pull}: ${why}`);
  return json(409, { error: why });
}

/** How many times the pull request and its diff are read when its head moves in between. */
const HEAD_TRIES = 3;

async function explainInput(call: TaskCall<ExplainClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, deps } = call;
  const record = await recordFor(call, target, INPUT);
  if (isResponse(record)) return record;
  if (!isAsked(record, claims.runId)) return json(409, { error: OVER });

  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(target.owner, target.name);
  if (installation === null) return await refuse(call, target, `the GitHub App is not installed on ${target.name}`);

  // The pull request as it is now, and its diff, read as Files changed reads it (pullDiffText).
  // GitHub will not make a diff past its own size limit: Claude is then told so. The diff is of
  // the head read before it only when the head read after it is the same: a push in between
  // has both read again, a few times at most, so the head, the paths and the diff are of one
  // commit. A head that keeps moving is a failure the worker tries again.
  let info: PullInfo | null;
  let diff = "";
  let cut = false;
  try {
    const reader = readerOf(deps, target.owner, target.name);
    info = await reader.pull(claims.pull);
    let tries = 0;
    while (info !== null) {
      diff = "";
      cut = false;
      const got = await pullDiffText(deps, target.owner, target.name, claims.pull).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 406) return undefined;
        throw error;
      });
      if (got === null) info = null;
      else if (got === undefined) cut = true;
      else diff = got;
      if (info === null) break;
      const after = await reader.pull(claims.pull);
      if (after === null || after.headSha === info.headSha) {
        info = after;
        break;
      }
      tries += 1;
      if (tries >= HEAD_TRIES) {
        deps.recent.note(INPUT, `${claims.repo}#${claims.pull} kept moving while its diff was read`);
        return json(502, { error: "GitHub could not be asked" });
      }
      info = after;
    }
  } catch (error) {
    // What GitHub refuses it refuses the next time too: the explanation fails now, and says why,
    // instead of after the worker's tries with "GitHub could not be asked".
    if (gitHubRefused(error)) {
      deps.recent.note(INPUT, `GitHub refused: ${safeReason(error)}`);
      return await refuse(call, target, `GitHub refused to give it (${error.status})`);
    }
    // A failure the worker may try again.
    deps.recent.note(INPUT, `GitHub failed: ${safeReason(error)}`);
    return json(502, { error: "GitHub could not be asked" });
  }
  if (info === null) return await refuse(call, target, "GitHub has no such pull request");
  const pull = info;

  // The files the explanation may name: all those the whole diff changes, before it is cut.
  const paths = [...new Set(filesOfDiff(diff, 0).files.map((file) => file.path))];
  if (diff.length > MAX_EXPLAIN_DIFF) {
    diff = diff.slice(0, MAX_EXPLAIN_DIFF);
    cut = true;
  }

  // The explanation is of the commit the task reads, and names only the diff's files.
  let kept: ExplainRecord | null;
  try {
    kept = await changeAsked(call, target, (now) => ({ ...now, headSha: pull.headSha, paths }));
  } catch (error) {
    deps.recent.note(INPUT, `the explanation was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: EXPLAIN_BUSY }) : json(502, { error: "the explanation could not be kept" });
  }
  if (kept === null) return json(409, { error: OVER });

  const github = await app.createRepoToken(installation, target.name, "read");
  const input: ExplainInput = {
    kind: "explain",
    runId: claims.runId,
    ticket: kept.ticket,
    repo: {
      key: target.key,
      owner: target.owner,
      name: target.name,
      cloneUrl: `https://github.com/${target.owner}/${target.name}.git`,
    },
    pull: {
      number: claims.pull,
      title: pull.title,
      body: pull.body,
      headSha: pull.headSha,
      diff,
      diffCut: cut,
      paths,
    },
    github,
  };
  return json(200, input);
}

async function explainResult(call: TaskCall<ExplainClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, body, deps } = call;
  // What Claude Code used is added up once, whatever becomes of the explanation.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: claims.repo });
  const record = await recordFor(call, target, RESULT);
  if (isResponse(record)) return record;
  // Told once already: a worker that tries again after a lost answer changes nothing.
  if (record.runId === claims.runId && record.state !== "explaining") return json(200, { ok: true, repeated: true });
  if (!isAsked(record, claims.runId)) return json(409, { error: "another explanation was asked for since" });
  const report = reportOf(record, body, deps.now());

  let kept: ExplainRecord | null;
  try {
    kept = await changeAsked(call, target, (now) => ({
      ...now,
      ...report.change,
      endedAt: deps.now(),
      paths: undefined,
    }));
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(RESULT, `the explanation of ${claims.repo}#${claims.pull} was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: EXPLAIN_BUSY }) : json(502, { error: "the explanation could not be kept" });
  }
  if (kept === null) return json(200, { ok: true, repeated: true });
  deps.recent.note(RESULT, `${claims.repo}#${claims.pull}: ${report.note}`);
  return report.answer;
}

/** What a task's report does to its explanation, what is noted, and what the task is told. */
function reportOf(
  record: ExplainRecord,
  body: unknown,
  now: number,
): { change: Pick<ExplainRecord, "state" | "error" | "explanation">; note: string; answer: HttpResponse } {
  if (isRecord(body) && body.status === "failed") {
    const said = typeof body.summary === "string" ? clean(body.summary, 600) : "";
    return {
      change: { state: "failed", error: said || "The explanation failed.", explanation: record.explanation },
      note: "the explanation failed",
      answer: json(200, { ok: true }),
    };
  }
  const read = readReport(body, record.paths ?? []);
  if (typeof read === "string") {
    return {
      change: {
        state: "failed",
        error: `The explanation came back in a shape that cannot be used: ${read}.`,
        explanation: record.explanation,
      },
      note: `the explanation was refused: ${read}`,
      answer: json(400, { error: read }),
    };
  }
  const explanation: FixExplanation = { headSha: record.headSha, at: new Date(now).toISOString(), ...read };
  return {
    change: { state: "ready", error: undefined, explanation },
    note: `the explanation is ready, ${explanation.files.length} of ${record.paths?.length ?? 0} files`,
    answer: json(200, { ok: true }),
  };
}

/** The agent's text, cut to `max` characters, with credentials taken out. */
export function clean(text: string, max: number): string {
  return head(redact(plainText(text)).trim(), max);
}

function cleanLine(text: string, max: number): string {
  return head(redact(oneLine(text)), max);
}

const lines = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * What a ready explanation says, checked. It says what the change does (summary), what was wrong
 * (problem) and what it does now; a worker older than that shape says the problem and the fix,
 * and is kept as it was. A file counts only when the diff changes it, and once; the lines past a
 * count are dropped. A coding run's own explanation is read with it too (run-explanation.ts).
 */
export function readReport(body: unknown, paths: readonly string[]): FixExplained | string {
  if (!isRecord(body) || body.status !== "ready" || !isRecord(body.explanation)) return "it is not an explanation";
  const said = body.explanation;
  const problem = typeof said.problem === "string" ? clean(said.problem, EXPLAIN_LIMITS.problem) : "";
  const summary = typeof said.summary === "string" ? cleanLine(said.summary, EXPLAIN_LIMITS.summary) : "";
  const now = lines(said.now)
    .map((item) => cleanLine(item, EXPLAIN_LIMITS.nowItem))
    .filter((item) => item !== "")
    .slice(0, EXPLAIN_LIMITS.now);
  const fix = typeof said.fix === "string" ? clean(said.fix, EXPLAIN_LIMITS.fix) : "";
  const plain = summary !== "" && now.length > 0;
  if (problem === "" || (!plain && fix === "")) return "it says not what the change does, or what was wrong";
  if (!Array.isArray(said.files)) return "it has no list of files";

  const allowed = new Set(paths);
  const files: FixExplanation["files"] = [];
  for (const entry of said.files as unknown[]) {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.note !== "string") continue;
    if (!allowed.has(entry.path) || files.some((known) => known.path === entry.path)) continue;
    const note = cleanLine(entry.note, EXPLAIN_LIMITS.note);
    if (note === "") continue;
    files.push({ path: entry.path, note });
    if (files.length === EXPLAIN_LIMITS.files) break;
  }
  const check = lines(said.check)
    .map((item) => cleanLine(item, EXPLAIN_LIMITS.checkItem))
    .filter((item) => item !== "")
    .slice(0, EXPLAIN_LIMITS.check);
  if (!plain) return { problem, fix, files, check };
  // The picture keeps its lines, each one cleaned.
  const flow = head(
    (typeof said.flow === "string" ? said.flow : "")
      .split("\n")
      .map((line) => redact(oneLine(line)))
      .filter((line) => line !== "")
      .slice(0, 8)
      .join("\n"),
    EXPLAIN_LIMITS.flow,
  );
  return { summary, problem, now, flow, files, check };
}
