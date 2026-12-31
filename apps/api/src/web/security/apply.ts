import { SECURITY_SAID } from "@autopilot/core";
import {
  MAX_FINDINGS_BYTES,
  READ_FINDINGS_BYTES,
  READ_SUMMARY_BYTES,
  SECURITY_KEYS,
  countFindings,
  emptyRepoSummary,
  readSummaryDoc,
  repoIdOfFinding,
  type FindingCounts,
  type FindingsDoc,
  type KeptFinding,
  type RepoSummary,
  type SummaryDoc,
} from "@autopilot/core/security";
import { fitFindings, mergeFindings, type MergePass, type MergeResult } from "@autopilot/core/security/node";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { runAfterMerge } from "./hooks";
import { changeDoc, findingsReader, readFindings } from "./store";

/**
 * The only ways a repository's findings are changed.
 *
 * - applyPass: one look (a scan's report, the match of kept packages, GitHub's alerts) is
 *   merged into what is kept (mergeFindings), and what follows a merge is done (hooks.ts).
 * - changeFinding, changeFindings: findings move, by a person's word, a ticket or a pull request.
 * - changeRepoSummary: what the summary says of a repository's scans changes.
 *
 * Each writes the findings first, which are the truth, and the summary after, which only
 * counts them. A summary that could not be written is counted again by the next change.
 */

/** A look that no longer held when its merge was to be written (applyPass's `holds`): nothing of it was kept. */
export class StalePass extends Error {
  constructor() {
    super("the look no longer holds: nothing of it was kept");
    this.name = "StalePass";
  }
}

/** What a merge left behind: what it found, the document as kept, and how the findings stand. */
export interface Applied extends MergeResult {
  doc: FindingsDoc;
  counts: FindingCounts;
  /**
   * Whether the summary was written too. False: the findings are kept and the summary is not,
   * so what `summary` was to say (a scan that is over, say) is not said. Merging the same look
   * again changes nothing in the findings and writes the summary: whoever handed the look in
   * is best told to try again.
   */
  summarised: boolean;
}

/**
 * Merges one look into the findings kept for its repository, and keeps them. `summary` says
 * what else the summary is to hold from now on: a scan that ends says so here, so the count
 * and the scan change together.
 *
 * `holds`, when given, is asked just before the findings are written, on every try: false
 * means the look may no longer change anything (a newer scan was started), and StalePass is
 * thrown with nothing written, nor anything that follows a merge done.
 *
 * Throws SecurityBusy when the findings kept changing under it, and NoBucket without a bucket.
 */
export async function applyPass(
  deps: Deps,
  pass: MergePass,
  options: { summary?: (entry: RepoSummary) => RepoSummary; holds?: () => Promise<boolean> } = {},
): Promise<Applied> {
  let result: MergeResult | undefined;
  let cut = 0;
  const { doc, changed } = await changeDoc(
    deps,
    SECURITY_KEYS.findings(pass.repoId),
    findingsReader(pass.repoId, pass.repo, pass.at),
    (kept): FindingsDoc => {
      result = mergeFindings(kept.findings, pass);
      const fitted = fitFindings(result.findings, MAX_FINDINGS_BYTES);
      cut = fitted.cut;
      return { v: 1, repoId: pass.repoId, repo: pass.repo, at: pass.at, findings: fitted.findings, leftOut: result.leftOut + fitted.cut };
    },
    { maxBytes: READ_FINDINGS_BYTES, ...(options.holds ? { holds: options.holds } : {}) },
  );
  // The merge always writes: nothing written is a look that no longer holds.
  if (!changed) throw new StalePass();
  // changeDoc called the change at least once, or it threw.
  const merged = result!;
  const keptIds = cut === 0 ? null : new Set(doc.findings.map((finding) => finding.id));
  const still = (list: KeptFinding[]): KeptFinding[] => (keptIds === null ? list : list.filter((finding) => keptIds.has(finding.id)));
  const applied: Applied = {
    findings: doc.findings,
    fresh: still(merged.fresh),
    back: still(merged.back),
    fixed: still(merged.fixed),
    forgotten: merged.forgotten ?? [],
    leftOut: doc.leftOut,
    doc,
    counts: countFindings(doc.findings, deps.now()),
    summarised: false,
  };
  applied.summarised = await summarise(deps, pass.repoId, pass.repo, applied.counts, options.summary);
  await runAfterMerge(deps, { pass, applied });
  return applied;
}

/**
 * Writes how a repository's findings stand into the summary. It never fails, and says whether
 * it wrote: the next change counts again.
 */
async function summarise(
  deps: Deps,
  repoId: number,
  repo: string,
  counts: FindingCounts,
  more?: (entry: RepoSummary) => RepoSummary,
): Promise<boolean> {
  try {
    await changeDoc(
      deps,
      SECURITY_KEYS.summary,
      readSummaryDoc,
      (summary) => {
        const kept = summary.repositories[String(repoId)];
        // A repository is named by the look that last saw it. Without a name there is nothing to list.
        const name = repo || kept?.repo;
        if (!name) return null;
        const entry = { ...(kept ?? emptyRepoSummary(name)), repo: name, counts };
        return {
          ...summary,
          at: new Date(deps.now()).toISOString(),
          repositories: { ...summary.repositories, [String(repoId)]: more ? more(entry) : entry },
        };
      },
      { maxBytes: READ_SUMMARY_BYTES },
    );
    // The sidebar's count is read again.
    deps.ui.security.memory.count = undefined;
    return true;
  } catch (error) {
    deps.recent.note("security", `the summary of ${repo} could not be written: ${safeReason(error)}`);
    return false;
  }
}

/**
 * Changes findings of one repository in one write: a ticket that covers every finding one
 * change fixes, say. `change` is given the findings as they are and the time, and gives the
 * whole list as it should be, or the contract's sentence for why not (state.ts gives both). It
 * may be called more than once. The answer is the list as kept, or the sentence.
 */
export async function changeFindings(
  deps: Deps,
  repoId: number,
  change: (findings: readonly KeptFinding[], now: number) => KeptFinding[] | string,
): Promise<KeptFinding[] | string> {
  const now = deps.now();
  let outcome: KeptFinding[] | string = SECURITY_SAID.noFinding;
  const { doc, changed } = await changeDoc(
    deps,
    SECURITY_KEYS.findings(repoId),
    findingsReader(repoId, "", new Date(now).toISOString()),
    (kept) => {
      outcome = change(kept.findings, now);
      return typeof outcome === "string" ? null : { ...kept, at: new Date(now).toISOString(), findings: outcome };
    },
    { maxBytes: READ_FINDINGS_BYTES },
  );
  if (changed) await summarise(deps, repoId, doc.repo, countFindings(doc.findings, now));
  return outcome;
}

/**
 * Changes one finding, by its id. `change` gives the finding as it should be, or the
 * contract's sentence for why not. The answer is the finding as kept, or the sentence:
 * SECURITY_SAID.noFinding when there is no such finding.
 */
export async function changeFinding(
  deps: Deps,
  id: string,
  change: (finding: KeptFinding, now: number) => KeptFinding | string,
): Promise<KeptFinding | string> {
  const repoId = repoIdOfFinding(id);
  if (repoId === null) return SECURITY_SAID.noFinding;
  let one: KeptFinding | string = SECURITY_SAID.noFinding;
  const outcome = await changeFindings(deps, repoId, (findings, now) => {
    const at = findings.findIndex((finding) => finding.id === id);
    one = at === -1 ? SECURITY_SAID.noFinding : change(findings[at]!, now);
    if (typeof one === "string") return one;
    const next = [...findings];
    next[at] = one;
    return next;
  });
  return typeof outcome === "string" ? outcome : one;
}

/**
 * Counts a repository's findings again and writes the count into the summary: for a count that
 * went stale because an acceptance ran out (FindingCounts.staleFrom).
 */
export async function recount(deps: Deps, repoId: number): Promise<void> {
  const doc = await readFindings(deps, repoId);
  await summarise(deps, repoId, doc.repo, countFindings(doc.findings, deps.now()));
}

/**
 * Changes what the summary says of one repository's scans. `change` gives the entry as it
 * should be, or a sentence for why not, which is then the answer and nothing is written: a scan
 * is started by setting `going` here, on the condition that none is going (isGoing), so two
 * clicks start one scan. It may be called more than once, each time with the summary as just
 * read (`summary`, to be read only: what holds every scan back is there, SummaryDoc.lostTasks).
 */
export async function changeRepoSummary(
  deps: Deps,
  repoId: number,
  repo: string,
  change: (entry: RepoSummary, now: number, summary: Readonly<SummaryDoc>) => RepoSummary | string,
): Promise<RepoSummary | string> {
  const now = deps.now();
  let outcome: RepoSummary | string = emptyRepoSummary(repo);
  await changeDoc(
    deps,
    SECURITY_KEYS.summary,
    readSummaryDoc,
    (summary) => {
      outcome = change({ ...(summary.repositories[String(repoId)] ?? emptyRepoSummary(repo)), repo }, now, summary);
      if (typeof outcome === "string") return null;
      return { ...summary, at: new Date(now).toISOString(), repositories: { ...summary.repositories, [String(repoId)]: outcome } };
    },
    { maxBytes: READ_SUMMARY_BYTES },
  );
  return outcome;
}
