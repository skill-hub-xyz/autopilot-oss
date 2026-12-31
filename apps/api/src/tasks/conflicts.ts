import {
  CONFLICT_LIMITS,
  repositories,
  head,
  isRecord,
  oddPaths,
  redact,
  repoFullName,
  type ConflictCheck,
  type ConflictFile,
  type ConflictResult,
  type ConflictsClaims,
  type ConflictsInput,
  type RepoTarget,
} from "@autopilot/core";
import type { PullInfo } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../errors";
import { keepTaskUsage } from "../usage-rollup";
import { json, type HttpResponse } from "../http";
import {
  CONFLICTS_BUSY,
  CONFLICTS_NO_BUCKET,
  changeConflict,
  endedAs,
  fixBlock,
  readTaggedConflict,
  type ConflictRecord,
} from "../web/development/conflict-fixes";
import { forgetPull, readerOf } from "../web/development/facts";
import { ownOf } from "../web/development/own-pulls";
import { DraftBusy, oneLine, plainText } from "../web/tickets/record";
import type { TaskCall } from "./index";

/**
 * A pull request's merge conflicts, fixed by Claude: the worker's calls to the control function.
 *
 * The task is handed the ticket and the pull request as text, the two branches by name, and a
 * token that reads its one repository. It asks for the token that pushes only once it has a
 * merge commit to push, and gets one only while it is still the fix asked for last: a token for
 * that one repository, as a coding run's. The worker itself pushes only to the pull request's
 * own branch, one of Autopilot's, on top of the commit the fix was asked on.
 *
 * What it reports was written by an agent that read the ticket, the pull request and the code,
 * so every text is cut to its limit and cleaned of anything shaped like a credential.
 */
export async function handleConflictsTask(call: TaskCall<ConflictsClaims>): Promise<HttpResponse> {
  const target = repositories().find((t) => repoFullName(t) === call.claims.repo);
  if (!target) return json(403, { error: "unknown repository" });
  switch (call.route) {
    case "/runs/input":
      return await conflictsInput(call, target);
    case "/runs/token":
      return await conflictsToken(call, target);
    case "/runs/result":
      return await conflictsResult(call, target);
    case "/runs/upload":
      return json(404, { error: "a fix of conflicts keeps no transcript" });
  }
}

const INPUT = "conflicts input";
const TOKEN = "conflicts token";
const RESULT = "conflicts result";
const OVER = "the fix is over";

/** The bucket and the fix the token names, or the answer when there is none to work on. */
async function recordFor(
  { claims, deps }: TaskCall<ConflictsClaims>,
  target: RepoTarget,
  what: string,
): Promise<ConflictRecord | HttpResponse> {
  const objects = deps.ui.development.writes;
  if (!objects) return json(409, { error: CONFLICTS_NO_BUCKET });
  try {
    const read = await readTaggedConflict(objects, target, claims.pull);
    return read?.record ?? json(404, { error: "no such fix" });
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(what, `the fix could not be read: ${safeReason(error)}`);
    return json(502, { error: "the fix could not be read" });
  }
}

const isResponse = (value: ConflictRecord | HttpResponse): value is HttpResponse => "statusCode" in value;

/** The task the token names is the one asked for last, and it has not reported. */
const isAsked = (record: ConflictRecord, runId: string) => record.runId === runId && record.state === "fixing";

/**
 * Changes the fix, when it is still the one this task was asked for. Null when it is not: a
 * newer ask replaced it, or the task reported already. Throws what the bucket throws.
 */
async function changeAsked(
  call: TaskCall<ConflictsClaims>,
  target: RepoTarget,
  change: (record: ConflictRecord) => ConflictRecord,
): Promise<ConflictRecord | null> {
  const { claims, deps } = call;
  const changed = await changeConflict(deps, deps.ui.development.writes!, target, claims.pull, (now) =>
    isAsked(now, claims.runId) ? change(now) : null,
  );
  return changed?.written ? changed.record : null;
}

/** The task cannot go on: the fix says why at once, instead of when the task gives up. */
async function refuse(call: TaskCall<ConflictsClaims>, target: RepoTarget, why: string): Promise<HttpResponse> {
  const { deps } = call;
  await changeAsked(call, target, (now) => endedAs(now, `Nothing was pushed. ${why}`, deps.now())).catch(() => undefined);
  deps.recent.note(INPUT, `refused the fix of ${call.claims.repo}#${call.claims.pull}: ${why}`);
  return json(409, { error: why });
}

/** A branch name git takes as one, and never as an option. */
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

async function conflictsInput(call: TaskCall<ConflictsClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, deps } = call;
  const record = await recordFor(call, target, INPUT);
  if (isResponse(record)) return record;
  if (!isAsked(record, claims.runId)) return json(409, { error: OVER });

  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(target.owner, target.name);
  if (installation === null) return await refuse(call, target, `The GitHub App is not installed on ${target.name}.`);

  // The pull request as it is now: the fix is made on the commit the person saw, on Autopilot's
  // own branch, and on nothing else.
  let info: PullInfo | null;
  try {
    info = await readerOf(deps, target.owner, target.name).pull(claims.pull);
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(INPUT, `GitHub failed: ${safeReason(error)}`);
    return json(502, { error: "GitHub could not be asked" });
  }
  // Autopilot's own, by its record or, opened before there were records, by the App's account.
  const block = fixBlock(info, await ownOf(deps, info ? [info] : [], true));
  if (info === null || block !== null) return await refuse(call, target, block ?? "GitHub has no such pull request.");
  if (info.headSha !== record.headSha) {
    return await refuse(call, target, "The pull request has new commits since the fix was asked for.");
  }
  const base = info.base ?? "";
  if (!BRANCH.test(base) || base === info.branch) {
    return await refuse(call, target, "GitHub did not say which branch the pull request merges into.");
  }

  let kept: ConflictRecord | null;
  try {
    kept = await changeAsked(call, target, (now) => ({ ...now, base }));
  } catch (error) {
    deps.recent.note(INPUT, `the fix was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: CONFLICTS_BUSY }) : json(502, { error: "the fix could not be kept" });
  }
  if (kept === null) return json(409, { error: OVER });

  const github = await app.createRepoToken(installation, target.name, "read");
  const { slug } = await app.describe();
  const input: ConflictsInput = {
    kind: "conflicts",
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
      title: info.title,
      body: info.body,
      branch: info.branch,
      base,
      headSha: info.headSha,
    },
    github,
    author: await deps.botIdentity(slug, github.token),
  };
  return json(200, input);
}

/**
 * The token that pushes: for that one repository, and only while this task is still the fix
 * asked for last. A task whose ask is over gets none, so it pushes nothing.
 */
async function conflictsToken(call: TaskCall<ConflictsClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, deps } = call;
  const record = await recordFor(call, target, TOKEN);
  if (isResponse(record)) return record;
  if (!isAsked(record, claims.runId)) return json(409, { error: OVER });
  const app = await deps.githubApp();
  const installation = await app.repoInstallationId(target.owner, target.name);
  if (installation === null) return json(409, { error: "the GitHub App is not installed" });
  return json(200, await app.createRepoToken(installation, target.name, "write"));
}

async function conflictsResult(call: TaskCall<ConflictsClaims>, target: RepoTarget): Promise<HttpResponse> {
  const { claims, body, deps } = call;
  // What Claude Code used is added up once, whatever becomes of the fix.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: claims.repo });
  const record = await recordFor(call, target, RESULT);
  if (isResponse(record)) return record;
  // Told once already: a worker that tries again after a lost answer changes nothing.
  if (record.runId === claims.runId && record.state !== "fixing") return json(200, { ok: true, repeated: true });
  if (!isAsked(record, claims.runId)) return json(409, { error: "another fix was asked for since" });
  const report = reportOf(record, body, deps.now());

  let kept: ConflictRecord | null;
  try {
    kept = await changeAsked(call, target, report.change);
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(RESULT, `the fix of ${claims.repo}#${claims.pull} was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy ? json(503, { error: CONFLICTS_BUSY }) : json(502, { error: "the fix could not be kept" });
  }
  if (kept === null) return json(200, { ok: true, repeated: true });
  // The pull request has a new head: the next look reads it from GitHub, and Home is built again.
  forgetPull(deps, target.owner, target.name, claims.pull);
  deps.webMemory.home = undefined;
  deps.recent.note(RESULT, `${claims.repo}#${claims.pull}: ${report.note}`);
  return report.answer;
}

/** What a task's report does to its fix, what is noted, and what the task is told. */
function reportOf(
  record: ConflictRecord,
  body: unknown,
  now: number,
): { change: (record: ConflictRecord) => ConflictRecord; note: string; answer: HttpResponse } {
  if (isRecord(body) && body.status === "failed") {
    const said = typeof body.summary === "string" ? clean(body.summary, 800) : "";
    return {
      change: (kept) => endedAs(kept, said || "The fix failed, and nothing was pushed.", now),
      note: "the conflicts were not fixed",
      answer: json(200, { ok: true }),
    };
  }
  const read = readFixed(body, record.base ?? "", now);
  if (typeof read === "string") {
    // Its commit may be on the branch all the same: the worker pushes before it reports.
    return {
      change: (kept) =>
        endedAs(kept, `The fix reported in a shape that cannot be used: ${read}. Look at the pull request on GitHub: its commit may be there.`, now),
      note: `the fix's report was refused: ${read}`,
      answer: json(400, { error: read }),
    };
  }
  return {
    change: (kept) => ({ ...kept, state: "fixed", error: undefined, endedAt: now, result: read }),
    note: `the conflicts are fixed at ${read.headSha.slice(0, 7)}, ${read.files.length} file(s) changed`,
    answer: json(200, { ok: true }),
  };
}

/** The agent's text, cut to `max` characters, with credentials taken out. */
function clean(text: string, max: number): string {
  return head(redact(plainText(text)).trim(), max);
}

function cleanLine(text: string, max: number): string {
  return head(redact(oneLine(text)), max);
}

const SHA = /^[0-9a-f]{40}$/;
const OUTCOMES: readonly unknown[] = ["passed", "failed", "not_run"];
const TOOK = ["branch", "base", "removed"] as const;

/** What a pushed fix says, checked. A file is named once; the entries past a count are dropped. */
function readFixed(body: unknown, base: string, now: number): ConflictResult | string {
  if (!isRecord(body) || body.status !== "fixed") return "it is not a fix";
  if (typeof body.headSha !== "string" || !SHA.test(body.headSha)) return "it names no commit";
  if (typeof body.baseSha !== "string" || !SHA.test(body.baseSha)) return "it names no base commit";
  if (!Array.isArray(body.files) || !Array.isArray(body.checks)) return "it has no list of files or checks";

  const files: ConflictFile[] = [];
  for (const entry of body.files as unknown[]) {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.note !== "string") continue;
    const path = entry.path;
    if (path === "" || path.length > 1_000 || oddPaths([path]).length > 0 || files.some((known) => known.path === path)) continue;
    const took = TOOK.find((word) => word === entry.took);
    files.push({
      path,
      conflicted: entry.conflicted === true,
      note: cleanLine(entry.note, CONFLICT_LIMITS.note),
      ...(took && entry.conflicted === true ? { took } : {}),
    });
    if (files.length === CONFLICT_LIMITS.files) break;
  }
  const checks: ConflictCheck[] = [];
  for (const entry of body.checks as unknown[]) {
    if (!isRecord(entry) || typeof entry.command !== "string" || !OUTCOMES.includes(entry.outcome)) continue;
    const command = cleanLine(entry.command, CONFLICT_LIMITS.command);
    if (command === "") continue;
    checks.push({
      command,
      outcome: entry.outcome as ConflictCheck["outcome"],
      note: typeof entry.note === "string" ? cleanLine(entry.note, CONFLICT_LIMITS.checkNote) : "",
    });
    if (checks.length === CONFLICT_LIMITS.checks) break;
  }
  return {
    headSha: body.headSha,
    base,
    baseSha: body.baseSha,
    summary: typeof body.summary === "string" ? clean(body.summary, CONFLICT_LIMITS.summary) : "",
    // Those that conflicted first, each group in the order reported.
    files: [...files.filter((file) => file.conflicted), ...files.filter((file) => !file.conflicted)],
    checks,
    at: new Date(now).toISOString(),
  };
}
