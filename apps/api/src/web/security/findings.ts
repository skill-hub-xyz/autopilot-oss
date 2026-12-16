import { SECURITY_SAID } from "@autopilot/core";
import { KEPT_FINDING_ID, isOpenNow, toDetail, toFindingsData, type KeptFinding } from "@autopilot/core/security";
import { safeReason } from "../../errors";
import { json } from "../../http";
import type { WebRoute } from "../route";
import { mayActOn, workableRepo } from "./actions";
import { ticketBoard } from "./board";
import { ticketStatusOf } from "./fix-loop";
import { trendOf } from "./notify";
import { repositoriesSeen } from "./registry";
import { answering, findFinding, readFindings, readSummary, refuse } from "./store";

/**
 * The findings in one list, and one finding's page.
 *
 * GET /api/security/findings      FindingsData: every repository's findings in one list
 * GET /api/security/findings/:id  FindingDetail
 *
 * The list is made of the documents of the repositories the GitHub App can see now
 * (repositoriesSeen) that the summary says have findings: one read each (readFindings), a few
 * at a time, and toFindingsData does the order, the cut and the totals. The finding's page is
 * one read (findFinding) and toDetail, with what the person may do by the tickets' rule
 * (mayActOn), so the page offers what the calls will answer. A ticket's status is what the fix
 * loop knows of its pull request, and else what Home's board says of the ticket (ticketStatusOf,
 * board.ts): one read shared with Home and the frame, never one per ticket. The trend comes from
 * notify.ts (trendOf).
 *
 * The function has half a gigabyte: of each repository's findings, only what a row shows is
 * held while the others are read (forTheList).
 */

/** How many repositories' findings are read at once. */
const READS_AT_ONCE = 6;


/** A finding with only what its row shows: the first place without its lines, and no history or texts. */
const forTheList = (finding: KeptFinding): KeptFinding => ({
  ...finding,
  detail: "",
  why: null,
  fix: null,
  history: [],
  places: finding.places.slice(0, 1).map((place) => ({ ...place, note: null, lines: null })),
  vulnerability: finding.vulnerability ? { ...finding.vulnerability, references: [], cwes: finding.vulnerability.cwes } : null,
});

export const listFindings: WebRoute["handle"] = ({ deps }) =>
  answering(async () => {
    const [seen, summary] = await Promise.all([repositoriesSeen(deps), readSummary(deps)]);
    const scanned = seen.repositories.filter((repository) => summary.repositories[String(repository.id)]?.counts);
    const findings: KeptFinding[] = [];
    for (let at = 0; at < scanned.length; at += READS_AT_ONCE) {
      const docs = await Promise.all(
        scanned.slice(at, at + READS_AT_ONCE).map((repository) =>
          readFindings(deps, repository.id, repository.fullName).catch((error: unknown) => {
            // One document that cannot be read leaves its repository out, not the list.
            deps.recent.note("security", `the findings of ${repository.fullName} could not be read: ${safeReason(error)}`);
            return null;
          }),
        ),
      );
      for (const doc of docs) if (doc) for (const finding of doc.findings) findings.push(forTheList(finding));
    }
    let lastScanAt: string | null = null;
    for (const repository of seen.repositories) {
      const ended = summary.repositories[String(repository.id)]?.lastScan?.endedAt;
      if (typeof ended === "string" && !Number.isNaN(Date.parse(ended)) && (lastScanAt === null || ended > lastScanAt)) lastScanAt = ended;
    }
    // Home's board only when a finding has a ticket whose standing it can tell.
    const ticketed = findings.some((finding) => finding.ticket !== null && isOpenNow(finding, deps.now()));
    const [trend, board] = await Promise.all([
      trendOf(deps).catch((error: unknown) => {
        deps.recent.note("security", `the trend could not be read: ${safeReason(error)}`);
        return [];
      }),
      ticketed ? ticketBoard(deps) : null,
    ]);
    return json(200, toFindingsData(findings, { now: deps.now(), lastScanAt, trend, statusOf: (finding) => ticketStatusOf(finding, board), sendable: (repo) => workableRepo(repo) !== undefined }));
  });

export const showFinding: WebRoute["handle"] = ({ deps, params, who }) =>
  answering(async () => {
    const id = params.id ?? "";
    if (!KEPT_FINDING_ID.test(id)) return refuse(SECURITY_SAID.noFinding);
    const found = await findFinding(deps, id);
    if (found === null) return refuse(SECURITY_SAID.noFinding);
    const board = found.finding.ticket !== null && isOpenNow(found.finding, deps.now()) ? await ticketBoard(deps) : null;
    return json(200, toDetail(found.finding, deps.now(), mayActOn(found.finding, who.role), ticketStatusOf(found.finding, board)));
  });
