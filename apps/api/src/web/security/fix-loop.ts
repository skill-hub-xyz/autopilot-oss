import { isRecord, type Status } from "@autopilot/core";
import {
  GITHUB_ALERTS,
  SECURITY_KEYS,
  isGoing,
  isOpenNow,
  pullEnded,
  stateNow,
  withEvent,
  withPull,
  type KeptFinding,
  type KeptPull,
  type KeptScan,
} from "@autopilot/core/security";
import { safeReason } from "../../errors";
import { readPullLink } from "../../home";
import { NOTE_MARKER } from "../../messages";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { runRecords } from "../runs/notes";
import { changeFindings } from "./apply";
import { workableRepo } from "./actions";
import type { AfterMerge, TickStep } from "./hooks";
import { repositoriesSeen, repositoryById } from "./registry";
import { baseUrlFor, readScheduleDoc } from "./schedule";
import { launchScan } from "./scans";
import { changeDoc, readDoc, readFindings, readSummary } from "./store";
import { ticketRuleStep } from "./ticket-rule";

/**
 * From a ticket to a fix that is proven.
 *
 * A finding with a ticket that Autopilot works on gets the ticket's pull request (withPull),
 * and learns when that is merged or closed (pullEnded). Merged is not fixed: the repository is
 * scanned again (launchScan), and the finding is fixed when that scan no longer sees it.
 *
 * The tickets to follow are listed at FIX_LOOP_KEY, one entry a ticket, put there when a ticket
 * is made for a repository Autopilot works on (watchTicket), and again when it is asked for
 * again or the repository's findings are merged (followTickets), should that write have failed. The findings stay the truth: each
 * look at an entry reads them, and an entry goes once none of its findings is open or accepted.
 * A tick looks at a few entries, each at most every few minutes:
 *
 * 1. A pull request that is open is asked of GitHub; merged or closed, its findings say so.
 * 2. A finding whose pull request is merged waits for a scan begun after the merge. None going,
 *    one is started (a few tries at most; the schedule's scans prove it as well). A scan after
 *    the merge that saw everything it looks for and still sees the finding sends it back to its
 *    ticket, with a line in its history; one that no longer sees it made it fixed in the merge.
 *    One that did not speak for the source still reporting it (its findings cut for size) proves
 *    nothing: another scan is asked for, as when none had begun.
 * 3. Otherwise the ticket's notes in Linear are read for the pull request a run opened in the
 *    finding's repository: a new one is put on the ticket's open findings.
 *
 * The ticket rule's waiting tickets are made here too, first (ticket-rule.ts), so the tick's
 * list in hooks.ts needs no step of its own for them.
 */

/** The tickets the fix loop follows. */
export const FIX_LOOP_KEY = SECURITY_KEYS.fixLoop;

/** A ticket the fix loop follows. */
export interface Watched {
  repoId: number;
  /** owner/name, when the ticket was made. */
  repo: string;
  /** Linear's id for the ticket. */
  ticketId: string;
  key: string;
  /** When it was put on the list, and last looked at. ISO 8601. */
  at: string;
  checkedAt: string | null;
  /** The scans started to prove its fix that did not prove it. */
  tries: number;
}

export interface FixLoopDoc {
  v: 1;
  watching: Watched[];
}

/** The most tickets followed at once. The oldest go first. */
export const MAX_WATCHED = 1_000;
/** How many entries one tick looks at, and how often one entry is looked at. */
export const PER_TICK = 5;
export const CHECK_EVERY_MS = 5 * 60_000;
/** The scans started to prove one fix, at most. The schedule's scans prove it after that. */
export const PROOF_TRIES = 3;

const iso = (now: number) => new Date(now).toISOString();

const readWatched = (value: unknown): Watched | null =>
  isRecord(value) &&
  typeof value.repoId === "number" &&
  typeof value.repo === "string" &&
  typeof value.ticketId === "string" &&
  typeof value.key === "string" &&
  typeof value.at === "string"
    ? {
        repoId: value.repoId,
        repo: value.repo,
        ticketId: value.ticketId,
        key: value.key,
        at: value.at,
        checkedAt: typeof value.checkedAt === "string" ? value.checkedAt : null,
        tries: typeof value.tries === "number" && value.tries > 0 ? Math.floor(value.tries) : 0,
      }
    : null;

export function readFixLoopDoc(value: unknown): FixLoopDoc {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.watching)) return { v: 1, watching: [] };
  return { v: 1, watching: value.watching.map(readWatched).filter((one): one is Watched => one !== null) };
}

/** Where Home's board has each of Autopilot's tickets, by key in upper case (board.ts). */
export type TicketBoard = ReadonlyMap<string, Status>;

/**
 * Where a finding's ticket stands on Autopilot, in Home's words. The fix loop's own record on the
 * finding (its pull request) comes first: a pull request open waits for a person's review, merged
 * is merged. Without one, or once it was closed, Home's board says (queued, working, stopped),
 * when it has the ticket; a closed one it does not have is cancelled. Otherwise nothing is
 * known (null). No ticket is asked of Linear for this.
 */
export function ticketStatusOf(finding: Pick<KeptFinding, "ticket" | "pull">, board: TicketBoard | null = null): Status | null {
  if (finding.ticket === null) return null;
  const onBoard = board?.get(finding.ticket.key.toUpperCase()) ?? null;
  if (finding.pull === null) return onBoard;
  if (finding.pull.state === "open") return "needs_you";
  if (finding.pull.state === "merged") return "merged";
  return onBoard ?? "cancelled";
}

/** Puts a ticket on the fix loop's list. It never fails: what it cannot keep is noted. */
export async function watchTicket(
  deps: Deps,
  ticket: { repoId: number; repo: string; ticketId: string; key: string },
): Promise<void> {
  await watchTickets(deps, [ticket]);
}

/** Puts every ticket given that is not on the fix loop's list there, in one write. It never fails. */
async function watchTickets(deps: Deps, tickets: readonly { repoId: number; repo: string; ticketId: string; key: string }[]): Promise<void> {
  if (tickets.length === 0) return;
  try {
    await changeDoc(deps, FIX_LOOP_KEY, readFixLoopDoc, (doc): FixLoopDoc | null => {
      const at = iso(deps.now());
      const missing = tickets.filter(
        (ticket, index) =>
          !doc.watching.some((one) => one.ticketId === ticket.ticketId && one.repoId === ticket.repoId) &&
          tickets.findIndex((other) => other.ticketId === ticket.ticketId && other.repoId === ticket.repoId) === index,
      );
      if (missing.length === 0) return null;
      const entries: Watched[] = missing.map((ticket) => ({ ...ticket, at, checkedAt: null, tries: 0 }));
      return { v: 1, watching: [...doc.watching, ...entries].slice(-MAX_WATCHED) };
    });
  } catch (error) {
    deps.recent.note("security", `${tickets.map((one) => one.key).join(", ")} could not be put on the fix loop's list: ${safeReason(error)}`);
  }
}

/**
 * After every merge of a repository's findings: each open finding with a ticket, in a
 * repository Autopilot works on, has its ticket on the fix loop's list. A write of the list that
 * failed when the ticket was made is made up for here, by itself, the next time the repository
 * is scanned. One read of the list a merge; a write only when one is missing.
 */
export const followTickets: AfterMerge = async (deps, { pass, applied }) => {
  if (!workableRepo(pass.repo)) return;
  const now = deps.now();
  const tickets = applied.doc.findings
    .filter((finding) => finding.ticket !== null && isOpenNow(finding, now))
    .map((finding) => ({ repoId: pass.repoId, repo: finding.repo, ticketId: finding.ticket!.id, key: finding.ticket!.key }));
  if (tickets.length === 0) return;
  const listed = (await readDoc(deps, FIX_LOOP_KEY, readFixLoopDoc)).watching;
  await watchTickets(
    deps,
    tickets.filter((ticket) => !listed.some((one) => one.ticketId === ticket.ticketId && one.repoId === ticket.repoId)),
  );
};

/** What one look at an entry came to. */
interface Looked {
  /** The entry goes from the list. */
  drop?: boolean;
  /** It is looked at again on the next tick, not in a few minutes. */
  again?: boolean;
  tries?: number;
  /** A few words for the tick's outcome. */
  said?: string;
}

const samePull = (a: KeptPull | null, b: KeptPull) =>
  a !== null && a.repo.toLowerCase() === b.repo.toLowerCase() && a.number === b.number;

/** When the fix loop saw the pull request merged: the line in the finding's history, or when it was opened. */
function mergedAt(finding: KeptFinding, pull: KeptPull): string {
  const line = [...finding.history].reverse().find((event) => event.kind === "merged" && event.url === pull.url);
  return line?.at ?? pull.at;
}

/** Whether a scan that is over speaks for a finding: it did all of its work, and looked for its kind. */
const spokeFor = (scan: KeptScan, finding: KeptFinding) =>
  scan.endedAt !== null && scan.ok === true && (scan.looked.length === 0 || scan.looked.includes(finding.kind));

/** The pull request a run opened for the ticket in the repository, newest first. Null: none yet. */
async function pullOfTicket(deps: Deps, entry: Watched): Promise<{ number: number; url: string; repo: string } | null> {
  const linear = await deps.linear();
  const records = runRecords(await linear.notes(entry.ticketId, NOTE_MARKER));
  for (const record of [...records].reverse()) {
    const link = readPullLink(record.pullUrl ?? undefined);
    const repo = link ? `${link.owner}/${link.name}` : "";
    if (link && repo.toLowerCase() === entry.repo.toLowerCase()) return { number: link.number, url: link.url, repo };
  }
  return null;
}

/** One look at a ticket the fix loop follows. */
async function follow(deps: Deps, entry: Watched): Promise<Looked> {
  const doc = await readFindings(deps, entry.repoId);
  const now = deps.now();
  const mine = doc.findings.filter((finding) => finding.ticket?.id === entry.ticketId);
  const live = mine.filter((finding) => isOpenNow(finding, now));
  if (live.length === 0) return { drop: !mine.some((finding) => stateNow(finding, now) === "accepted") };
  const ofTicket = (finding: KeptFinding) => finding.ticket?.id === entry.ticketId;

  // 1. Its pull request, while it is open.
  const open = live.find((finding) => finding.pull?.state === "open")?.pull ?? null;
  if (open) {
    const [owner = "", name = ""] = open.repo.split("/");
    const token = await keptRepoToken(deps, owner, name, "pulls");
    const pull = await deps.repo(token, owner, name).pull(open.number);
    if (pull === null || pull.state === "open") return {};
    const ended = pull.state;
    await changeFindings(deps, entry.repoId, (findings, at) =>
      findings.map((finding) => (ofTicket(finding) && samePull(finding.pull, open) ? pullEnded(finding, ended, at) : finding)),
    );
    return { again: true, tries: 0, said: `${entry.key}: pull request #${open.number} ${ended}` };
  }

  // 2. Merged: the scan that proves the fix.
  const waiting = live.filter((finding) => finding.pull?.state === "merged" && finding.state === "fixing");
  if (waiting.length > 0) {
    const pull = waiting[0]!.pull!;
    const since = mergedAt(waiting[0]!, pull);
    const summary = (await readSummary(deps)).repositories[String(entry.repoId)];
    const last = summary?.lastScan ?? null;
    // The scan after the merge that speaks for its findings' kind, when there is one.
    const proof = last && last.startedAt >= since && waiting.some((finding) => spokeFor(last, finding)) ? last : null;
    const seen = proof ? waiting.filter((finding) => spokeFor(proof, finding) && finding.last.scan === proof.runId) : [];
    // Not seen by it, and still open: either GitHub's alerts still report it, and it waits for
    // them, or a scan's source still does, which that scan did not speak for (its findings were
    // cut for size, say, while another scanner of the kind ended well). Then the proof is still
    // owed, and the next look is asked for below.
    const owed = proof !== null && seen.length === 0 && waiting.some((finding) => finding.sources.some((source) => source.open && source.key !== GITHUB_ALERTS));
    if (proof && seen.length === 0 && !owed) return {};
    if (proof && seen.length > 0) {
      const ids = new Set(seen.map((finding) => finding.id));
      const commit = proof.commit.slice(0, 7);
      await changeFindings(deps, entry.repoId, (findings, at) =>
        findings.map((finding) =>
          ids.has(finding.id) && finding.state === "fixing" && finding.pull?.state === "merged"
            ? withEvent(
                { ...finding, state: "ticket", stateAt: iso(at) },
                {
                  at: iso(at),
                  kind: "pull",
                  text: `The scan of ${commit} after pull request #${pull.number} was merged still sees it`,
                  by: null,
                  url: pull.url,
                },
              )
            : finding,
        ),
      );
      return { tries: 0, said: `${entry.key}: the scan after #${pull.number} still sees ${seen.length}` };
    }
    // A scan is going: it ends soon, and the next look sees whether it began after the merge.
    if (isGoing(summary?.going ?? null, now)) return {};
    if (entry.tries >= PROOF_TRIES) return {};
    // The address the schedule keeps for the tick: a copy of the function that only ticks
    // knows none of its own, and only a function URL is given a worker's token.
    const baseUrl = baseUrlFor(deps, await readDoc(deps, SECURITY_KEYS.schedule, readScheduleDoc));
    if (!baseUrl) {
      deps.recent.note("security", `${entry.key}: no address for a scan to call back yet, so its fix is not proven yet`);
      return {};
    }
    const repository = repositoryById(await repositoriesSeen(deps), entry.repoId);
    if (!repository) {
      deps.recent.note("security", `${entry.key}: the GitHub App no longer sees ${entry.repo}, so its fix cannot be proven`);
      return { drop: true };
    }
    const started = await launchScan(deps, { repository, trigger: "pull", by: null, baseUrl });
    if ("started" in started) {
      return { tries: entry.tries + 1, said: `scanning ${repository.fullName} to prove ${entry.key}` };
    }
    // A scan going already proves it as well; every agent slot in use frees up, and lost scans'
    // workers stop. None is a try.
    if (started.reason === "scanning" || started.reason === "slotsFull" || started.reason === "lostStopping") return {};
    deps.recent.note("security", `${entry.key}: the scan to prove its fix did not start: ${started.refused}`);
    return { tries: entry.tries + 1 };
  }

  // 3. The pull request a run opened for the ticket.
  const found = await pullOfTicket(deps, entry);
  if (found === null) return {};
  const pull: KeptPull = { repo: found.repo, number: found.number, url: found.url, state: "open", at: iso(now) };
  if (live.every((finding) => samePull(finding.pull, pull))) return {};
  await changeFindings(deps, entry.repoId, (findings, at) =>
    findings.map((finding) =>
      ofTicket(finding) && isOpenNow(finding, at) ? withPull(finding, { ...pull, at: iso(at) }) : finding,
    ),
  );
  return { again: true, tries: 0, said: `${entry.key}: pull request #${found.number}` };
}

export const fixLoopStep: TickStep = async (deps, context) => {
  const said: string[] = [];
  // A ticket is made in the team set in Settings: until this copy has read it, the waiting
  // tickets wait for the next minute, rather than go to another team on a guess.
  const rule = context?.teamKnown === false
    ? ""
    : await ticketRuleStep(deps, context).catch((error) => {
        deps.recent.note("security", `the ticket rule's waiting tickets failed: ${safeReason(error)}`);
        return "";
      });
  if (rule) said.push(rule);

  const now = deps.now();
  const { watching } = await readDoc(deps, FIX_LOOP_KEY, readFixLoopDoc);
  const due = watching
    .filter((entry) => entry.checkedAt === null || now - Date.parse(entry.checkedAt) >= CHECK_EVERY_MS)
    .sort((a, b) => (a.checkedAt ?? "").localeCompare(b.checkedAt ?? ""))
    .slice(0, PER_TICK);
  if (due.length === 0) return said.join("; ");

  const looked = new Map<string, Looked>();
  for (const entry of due) {
    try {
      const result = await follow(deps, entry);
      looked.set(entry.ticketId, result);
      if (result.said) said.push(result.said);
    } catch (error) {
      deps.recent.note("security", `the fix loop could not follow ${entry.key}: ${safeReason(error)}`);
      looked.set(entry.ticketId, {});
    }
  }
  await changeDoc(deps, FIX_LOOP_KEY, readFixLoopDoc, (doc): FixLoopDoc => ({
    v: 1,
    watching: doc.watching.flatMap((entry) => {
      const result = looked.get(entry.ticketId);
      if (!result) return [entry];
      if (result.drop) return [];
      return [{ ...entry, checkedAt: result.again ? null : iso(now), tries: result.tries ?? entry.tries }];
    }),
  }));
  return said.join("; ");
};
