import {
  READ_SUMMARY_BYTES,
  REPOSITORIES_FRESH_MINUTES,
  SECURITY_KEYS,
  readRepositoriesDoc,
  readSummaryDoc,
  type RepositoriesDoc,
  type SeenRepository,
} from "@autopilot/core/security";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import type { Deps } from "../../ports";
import { changeDoc, readDoc } from "./store";

/**
 * The repositories Security covers: every one the GitHub App can see, wherever it is
 * installed, and no list of Autopilot's own.
 *
 * GitHub is asked at most every ten minutes; between, the list kept in the bucket is used. A
 * repository the App no longer sees is taken out of the summary, so it is counted and listed
 * no longer; its findings stay where they are kept, and count again if the App is given it back.
 */

const FRESH_MS = REPOSITORIES_FRESH_MINUTES * 60_000;

/**
 * The repositories the App can see. `maxAgeMs` says how old a kept list may be: 0 asks GitHub
 * now. When GitHub cannot be asked, the kept list is used however old it is; with none kept,
 * it fails as GitHub's (UpstreamError).
 */
export async function repositoriesSeen(deps: Deps, options: { maxAgeMs?: number } = {}): Promise<RepositoriesDoc> {
  const kept = await readDoc(deps, SECURITY_KEYS.repositories, readRepositoriesDoc, READ_SUMMARY_BYTES);
  const age = kept === null ? Number.POSITIVE_INFINITY : deps.now() - Date.parse(kept.at);
  if (kept !== null && age >= 0 && age < (options.maxAgeMs ?? FRESH_MS)) return kept;

  let seen: { repositories: SeenRepository[]; more: boolean };
  try {
    seen = await deps.ui.security.repositories();
  } catch (error) {
    deps.recent.note("security", `GitHub could not list the App's repositories: ${safeReason(error)}`);
    if (kept !== null) return kept;
    throw new UpstreamError("GitHub", error);
  }
  const doc: RepositoriesDoc = { v: 1, at: new Date(deps.now()).toISOString(), repositories: seen.repositories, more: seen.more };
  await changeDoc(deps, SECURITY_KEYS.repositories, readRepositoriesDoc, () => doc, { maxBytes: READ_SUMMARY_BYTES });
  // Only a whole list says a repository is gone.
  if (!seen.more) await forget(deps, new Set(seen.repositories.map((repository) => String(repository.id))));
  return doc;
}

/** Takes the repositories the App no longer sees out of the summary. */
async function forget(deps: Deps, seen: ReadonlySet<string>): Promise<void> {
  try {
    await changeDoc(
      deps,
      SECURITY_KEYS.summary,
      readSummaryDoc,
      (summary) => {
        const kept = Object.entries(summary.repositories).filter(([id]) => seen.has(id));
        if (kept.length === Object.keys(summary.repositories).length) return null;
        return { ...summary, at: new Date(deps.now()).toISOString(), repositories: Object.fromEntries(kept) };
      },
      { maxBytes: READ_SUMMARY_BYTES },
    );
  } catch (error) {
    // The list is right all the same; the summary is put right the next time.
    deps.recent.note("security", `the summary could not be tidied: ${safeReason(error)}`);
  }
}

/** A repository by its name, whatever the case. */
export const repositoryNamed = (doc: RepositoriesDoc, fullName: string): SeenRepository | undefined =>
  doc.repositories.find((repository) => repository.fullName.toLowerCase() === fullName.toLowerCase());

/** A repository by GitHub's number for it. */
export const repositoryById = (doc: RepositoriesDoc, id: number): SeenRepository | undefined =>
  doc.repositories.find((repository) => repository.id === id);
