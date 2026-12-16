import { GITHUB_ALERTS, sourceIsOn, type RepoSummary, type SeenRepository } from "@autopilot/core/security";
import { HttpError } from "@autopilot/connectors/http";
import type { AlertsRead } from "@autopilot/connectors/github-alerts";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { applyPass, changeRepoSummary } from "./apply";
import { readSettings } from "./store";

/**
 * GitHub's own alerts, as one more source of findings.
 *
 * After a scan of a repository has been merged, and while the source `github-alerts` is on, its
 * Dependabot alerts are read (deps.ui.security.alerts, with a token of the access "alerts") and
 * merged as a look of their own (applyPass): commit and scan null, and speaking for
 * `github-alerts` only when every open alert was read. So a vulnerability both report is one
 * finding with two sources, and one only GitHub reports is a finding too.
 *
 * It gives what stands in the source's way, in words for Settings ("Dependabot alerts are off
 * in this repository"), or null when nothing does. That sentence is kept on the repository's
 * summary (RepoSummary.sourceNotes, under the source's key), and taken off once the alerts are
 * read whole again. A refusal by GitHub is no error: the source is then empty, and says why.
 */

/** When the App may not be given a token that reads alerts at all. */
export const ALERTS_NO_TOKEN = "The GitHub App may not read Dependabot alerts: give it leave to read them in its permissions";
/** When GitHub failed, rather than refused. */
export const ALERTS_FAILED = "GitHub could not be asked for its Dependabot alerts: they are read again at the next scan";

async function readAlerts(deps: Deps, repository: SeenRepository): Promise<AlertsRead> {
  let token: string;
  try {
    const app = await deps.githubApp();
    token = (await app.createRepoToken(repository.installationId, repository.name, "alerts")).token;
  } catch (error) {
    // GitHub turns down a token for a permission the App was not given.
    if (error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 429) {
      return { ok: false, note: ALERTS_NO_TOKEN, findings: [] };
    }
    throw error;
  }
  return await deps.ui.security.alerts({ token, owner: repository.owner, name: repository.name });
}

/** Writes the note on the repository's summary, or takes it off. Never fails. */
async function keepNote(deps: Deps, repository: SeenRepository, note: string | null): Promise<void> {
  try {
    await changeRepoSummary(deps, repository.id, repository.fullName, (entry): RepoSummary | string => {
      const notes = { ...(entry.sourceNotes ?? {}) };
      if ((notes[GITHUB_ALERTS] ?? null) === note) return "nothing to change";
      if (note === null) delete notes[GITHUB_ALERTS];
      else notes[GITHUB_ALERTS] = note;
      const { sourceNotes: _gone, ...rest } = entry;
      return Object.keys(notes).length > 0 ? { ...rest, sourceNotes: notes } : rest;
    });
  } catch (error) {
    deps.recent.note("security", `the note on ${repository.fullName}'s GitHub alerts was not kept: ${safeReason(error)}`);
  }
}

export async function lookAtAlerts(deps: Deps, repository: SeenRepository): Promise<string | null> {
  const settings = await readSettings(deps);
  if (!sourceIsOn(settings.sources, GITHUB_ALERTS)) {
    await keepNote(deps, repository, null);
    return null;
  }
  let read: AlertsRead;
  try {
    read = await readAlerts(deps, repository);
  } catch (error) {
    deps.recent.note("security", `GitHub's alerts for ${repository.fullName} could not be read: ${safeReason(error)}`);
    await keepNote(deps, repository, ALERTS_FAILED);
    return ALERTS_FAILED;
  }
  // Only what speaks in GitHub's name is merged as GitHub's.
  const findings = read.findings.filter((finding) => finding.source.key === GITHUB_ALERTS && finding.vulnerability !== null);
  const whole = read.ok && findings.length === read.findings.length;
  if (whole || findings.length > 0) {
    await applyPass(deps, {
      repoId: repository.id,
      repo: repository.fullName,
      at: new Date(deps.now()).toISOString(),
      commit: null,
      scan: null,
      speaksFor: whole ? [GITHUB_ALERTS] : [],
      findings,
    });
  }
  const note = whole ? null : read.note.trim() || "Not every one of GitHub's open alerts could be read";
  await keepNote(deps, repository, note);
  return note;
}
