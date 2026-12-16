import {
  COMMIT_SHA,
  addToBaseRecord,
  isRecord,
  readBaseRecord,
  readBaseUnits,
  type BaseRecord,
  type CodeClaims,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";

/**
 * POST /runs/base-failures: what a repository's tests did on one base commit, kept for the next
 * run on that commit (core's base-failures.ts says what it holds, and why it can be trusted).
 *
 * - `{ commit }` reads it: `{ units }`, or `{ units: null }` when nothing is kept for that commit.
 * - `{ commit, units }` adds a run's verdicts to it.
 *
 * Only a coding run's token opens it, and the repository is always the token's, never the body's:
 * a run reads and writes its own repository's records alone. The commit must be a full commit id,
 * and everything is checked against its limits before it is kept. Without a bucket nothing is
 * kept, and the run checks the base itself, as it always has: a 409, which the worker does not
 * try again.
 */
export async function baseFailures(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  if (!isRecord(body) || typeof body.commit !== "string" || !COMMIT_SHA.test(body.commit)) {
    return json(400, { error: "name the base commit" });
  }
  const objects = deps.ui.objects;
  if (!objects) return json(409, { error: "Autopilot has no bucket to keep this in yet" });
  const { commit } = body;
  const key = baseFailuresKey(claims.repo, commit);
  // Conditional writes where the bucket has them: two runs on one commit keep each other's units.
  const writes = deps.ui.ops?.writes ?? null;
  const read = async (): Promise<{ kept: BaseRecord | null; etag: string | null }> => {
    if (!writes) return { kept: readBaseRecord(await objects.getJson(key), claims.repo, commit), etag: null };
    const got = await writes.getJsonTagged(key);
    return { kept: got ? readBaseRecord(got.value, claims.repo, commit) : null, etag: got?.etag ?? null };
  };
  const at = `${claims.repo} at ${commit.slice(0, 7)}`;
  let first: { kept: BaseRecord | null; etag: string | null };
  try {
    first = await read();
  } catch (error) {
    deps.recent.note(ROUTE, `the record of ${at} could not be read: ${safeReason(error)}`);
    return json(502, { error: "the record could not be read" });
  }
  if (body.units === undefined) return json(200, { units: first.kept?.units ?? null });

  const units = readBaseUnits(body.units);
  if (units === null) return json(400, { error: "the units are not verdicts that can be kept" });
  let record: BaseRecord | null = null;
  try {
    let now = first;
    for (let tries = 1; ; tries++) {
      const next = addToBaseRecord(now.kept, { repo: claims.repo, commit, runId: claims.runId }, units);
      if (!writes) {
        await objects.putJson(key, next);
        record = next;
        break;
      }
      const written = await writes.putJsonIf(key, next, now.etag === null ? { ifNoneMatch: "*" } : { ifMatch: now.etag });
      if (written !== null) {
        record = next;
        break;
      }
      if (tries >= WRITE_TRIES) break;
      // Another run wrote first: its units are read, and this run's added to them.
      now = await read();
    }
  } catch (error) {
    deps.recent.note(ROUTE, `the record of ${at} could not be kept: ${safeReason(error)}`);
    return json(502, { error: "the record could not be kept" });
  }
  // Never a failure for the run: the next run on this commit checks the base itself.
  if (record === null) {
    deps.recent.note(ROUTE, `the record of ${at} was not kept: another run kept writing it`);
    return json(200, { ok: false, kept: 0 });
  }
  deps.recent.note(ROUTE, `${at}: ${units.length} unit(s) from run ${claims.runId}, ${record.units.length} kept`);
  return json(200, { ok: true, kept: record.units.length });
}

/** How many times a run's units are written, when another run wrote the record in between. */
const WRITE_TRIES = 4;

const ROUTE = "POST /runs/base-failures";

/**
 * Where a repository's record for one commit is kept: in the transcripts folder, which the
 * control function's role already reads and writes, and which is emptied after 30 days, by when
 * no run works from that commit any more.
 */
export function baseFailuresKey(repo: string, commit: string): string {
  return `transcripts/base-failures/${repo}/${commit}.json`;
}
