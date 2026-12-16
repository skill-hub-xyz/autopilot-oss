import type { CodeClaims } from "@autopilot/core";
import { compareFindings } from "@autopilot/core/screens";
import {
  PULL_CHECK_NOTES,
  PULL_CHECK_ROWS,
  SCAN_MATCH_AGAIN,
  SECURITY_KEYS,
  pullBaseNotes,
  pullCheckBranchKey,
  readPullBases,
  readPullFailed,
  readScanReport,
  sourceShown,
  toRow,
  whenFor,
  type KeptPullCheck,
  type PullCheckAnswer,
  type PullCheckStart,
  type ScanReport,
} from "@autopilot/core/security";
import { mergeFindings, notKeptOpen } from "@autopilot/core/security/node";
import { isRecord } from "@autopilot/core";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { dataForWorker, sourcesOn, workerAnswer } from "../../tasks/scan";
import { repositoriesSeen, repositoryNamed } from "./registry";
import { NoBucket, bucketOf, readFindings, readManifest, readSettings, readSummary, saltFor, wroteShown } from "./store";

/**
 * The check on each pull request Autopilot opens.
 *
 * A coding run scans its own work before it opens its pull request, and asks here what the
 * change would bring in: POST /runs/security, with the run's own token (PullCheckAsk in
 * packages/core/src/security/pull.ts).
 *
 * - "start": only when the repository's setting says so (whenFor(...).onPull), the GitHub App
 *   sees the repository and there is a bucket, is it checked; otherwise the answer is
 *   { check: false } and the run does nothing at all. A check gets what a scan gets: the
 *   sources that are on, the data with an address for each piece, the repository's salt.
 * - "found": what the run found is read as a scan's report is (readScanReport), field by field,
 *   of the token's own repository. Matched against an older build of the data than the one
 *   kept now, it is answered 409 with SCAN_MATCH_AGAIN, as a scan is. What is not open in the
 *   repository already (notKeptOpen) is the change's own; nothing is merged into the
 *   repository's findings, for the pull request's branch is not the branch scans read. What it
 *   brings in is kept with the run (SECURITY_KEYS.pull), and answered as rows.
 * - "failed": the check could not be made. That is kept with the run too, so the page can say so.
 *
 * Each check is kept twice: with its run, and as the newest check of the run's branch
 * (pullCheckBranchKey), which is how the ticket page finds a pull request's check (pull-card.ts).
 */
export async function handlePullCheck(call: { claims: CodeClaims; body: unknown; deps: Deps }): Promise<HttpResponse> {
  const { body } = call;
  if (!isRecord(body)) return json(400, { error: "say what the check is about: start, found or failed" });
  switch (body.what) {
    case "start":
      return await workerAnswer(() => start(call));
    case "found":
      return await workerAnswer(() => found(call, body));
    case "failed":
      return await workerAnswer(() => failed(call, body));
    default:
      return json(400, { error: "say what the check is about: start, found or failed" });
  }
}

const OFF: PullCheckStart = { check: false };

/** The repository the run is in, as the GitHub App sees it, when its pull requests are checked. */
async function checkedRepository(deps: Deps, claims: CodeClaims): Promise<{ id: number; fullName: string } | null> {
  const repository = repositoryNamed(await repositoriesSeen(deps), claims.repo);
  if (!repository) return null;
  const settings = await readSettings(deps);
  return whenFor(settings, repository.id).onPull ? { id: repository.id, fullName: repository.fullName } : null;
}

async function start(call: { claims: CodeClaims; deps: Deps }): Promise<HttpResponse> {
  const { deps, claims } = call;
  let repository;
  try {
    repository = await checkedRepository(deps, claims);
  } catch (error) {
    // Without a bucket there is no Security to check for.
    if (error instanceof NoBucket) return json(200, OFF);
    throw error;
  }
  if (repository === null) return json(200, OFF);
  const [settings, manifest, salt] = await Promise.all([readSettings(deps), readManifest(deps), saltFor(deps, repository.id)]);
  const answer: PullCheckStart = {
    check: true,
    repoId: repository.id,
    sources: sourcesOn(settings),
    data: await dataForWorker(deps, manifest),
    salt,
  };
  return json(200, answer);
}

/** One line for each scanner that did not end well, and for what was not compared. */
/** The base images of a repository's last scan; none when the summary cannot be read (the check goes on without its note). */
async function lastImages(deps: Deps, repoId: number) {
  try {
    return (await readSummary(deps)).repositories[String(repoId)]?.images ?? [];
  } catch {
    return [];
  }
}

function notesOf(report: ScanReport, refused: readonly string[], more: number): string[] {
  const notes: string[] = [];
  for (const scanner of report.scanners) {
    if (scanner.ok) continue;
    // Could not check everything, through nobody's failure: said in its own words, never as "did not finish".
    if (scanner.partial) {
      if (scanner.note) notes.push(scanner.note.slice(0, 300));
      continue;
    }
    const name = sourceShown(scanner.key).name;
    const why = scanner.note ? `: ${scanner.note.replace(/[.\s]+$/, "")}.` : ".";
    notes.push(`${name} did not finish${why} What it looks for was not checked.`.slice(0, 300));
  }
  if (refused.length > 0) notes.push(`${refused.length} of the findings could not be read, and were not compared.`);
  if (more > 0) notes.push(`${more} more findings of this commit were not compared: there were too many to send.`);
  return notes.slice(0, PULL_CHECK_NOTES);
}

async function keep(deps: Deps, claims: CodeClaims, repoId: number, check: Omit<KeptPullCheck, "v" | "repoId" | "repo" | "runId" | "issueKey" | "branch" | "at">): Promise<void> {
  const doc: KeptPullCheck = {
    v: 1,
    repoId,
    repo: claims.repo,
    runId: claims.runId,
    issueKey: claims.issueKey,
    branch: claims.branch,
    at: new Date(deps.now()).toISOString(),
    ...check,
  };
  const objects = bucketOf(deps);
  await objects.putJson(SECURITY_KEYS.pull(repoId, claims.runId), doc);
  // The newest check of the branch, for the ticket page to find in one read (pull-card.ts).
  await objects.putJson(pullCheckBranchKey(claims.repo, claims.branch), doc);
  // The ticket's page shows it.
  wroteShown(deps, SECURITY_KEYS.pull(repoId, claims.runId));
}

async function found(call: { claims: CodeClaims; deps: Deps }, body: Record<string, unknown>): Promise<HttpResponse> {
  const { deps, claims } = call;
  const at = new Date(deps.now()).toISOString();
  // What the run found is read as a scan's report of the token's repository: every field checked.
  const read = readScanReport({
    v: 1,
    repo: claims.repo,
    commit: body.commit,
    startedAt: at,
    endedAt: at,
    data: body.data ?? null,
    scanners: body.scanners,
    looked: [],
    findings: body.findings,
    leftOut: 0,
  });
  if (typeof read === "string") return json(400, { error: `what the check found cannot be read: ${read}` });
  const { report, refused } = read;
  const more = typeof body.more === "number" && Number.isInteger(body.more) && body.more > 0 ? Math.min(body.more, 10_000_000) : 0;

  const repository = repositoryNamed(await repositoriesSeen(deps), claims.repo);
  if (!repository) return json(404, { error: "the GitHub App does not see this repository any more" });

  // Data gathered again while the run matched: it matches again, against what is kept now.
  const manifest = await readManifest(deps);
  if (manifest !== null && report.data !== null && report.data !== manifest.version) {
    return json(409, { error: SCAN_MATCH_AGAIN, data: manifest.version });
  }

  const kept = await readFindings(deps, repository.id, repository.fullName);
  const own = notKeptOpen(kept.findings, report.findings);
  // Made into findings as a merge would make them, only to be shown: nothing is kept in the repository's findings.
  const made = mergeFindings([], {
    repoId: repository.id,
    repo: repository.fullName,
    at,
    commit: report.commit,
    scan: claims.runId,
    speaksFor: [],
    findings: own,
  });
  const now = deps.now();
  const rows = made.fresh.map((finding) => toRow(finding, now)).sort(compareFindings);
  const answer: PullCheckAnswer = {
    fresh: rows.slice(0, PULL_CHECK_ROWS),
    more: rows.length - Math.min(rows.length, PULL_CHECK_ROWS),
    notes: [...notesOf(report, refused, more), ...pullBaseNotes(readPullBases(body.bases), await lastImages(deps, repository.id))].slice(0, PULL_CHECK_NOTES),
  };
  await keep(deps, claims, repository.id, { commit: report.commit, checked: true, data: report.data, ...answer });
  deps.recent.note("security", `checked ${claims.repo} at ${report.commit.slice(0, 7)} for run ${claims.runId}: ${rows.length} brought in`);
  return json(200, answer);
}

async function failed(call: { claims: CodeClaims; deps: Deps }, body: Record<string, unknown>): Promise<HttpResponse> {
  const { deps, claims } = call;
  const read = readPullFailed(body);
  if (typeof read === "string") return json(400, { error: `the note cannot be read: ${read}` });
  const repository = repositoryNamed(await repositoriesSeen(deps), claims.repo);
  if (!repository) return json(404, { error: "the GitHub App does not see this repository any more" });
  await keep(deps, claims, repository.id, { commit: read.commit, checked: false, data: null, fresh: [], more: 0, notes: [read.note] });
  return json(200, { ok: true });
}
