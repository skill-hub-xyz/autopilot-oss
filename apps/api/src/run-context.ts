import {
  CONTEXT_LIMITS,
  INSIGHTS_TICKETS_KEY,
  KIND_WORDS,
  TICKET_KEY,
  answerSummary,
  handover,
  isRecord,
  ledgerKey,
  readInsightsRows,
  readLedger,
  readRunRecord,
  redact,
  refWord,
  repositories,
  runRecordKey,
  seenOf,
  whyOf,
  type CodeClaims,
  type CopyRef,
  type FeatureDetail,
  type FixExplanation,
  type InsightsRow,
  type LinkStands,
  type LinkedTicket,
  type OtherRepository,
  type RepoTarget,
  type RepositoryGrant,
  type Status,
  type TicketHistory,
  type TicketFileSeen,
  type TicketLookup,
} from "@autopilot/core";
import type { BlockingIssue, LinkedTickets } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { keepRunRead } from "./run-record";
import { isTeamTicketKey } from "./send";
import { readWaitsOrNone } from "./waits";
import { readFeatureDetail } from "./web/development/features";
import { ownPullOf } from "./web/development/own-pulls";
import { letIn } from "./web/team/members";
import { assigneeOfTicket, doorView, peopleNow, refuseFor, type View } from "./web/team/mine";

/**
 * What a coding run may find out beyond its own repository before it asks the person (core's
 * run-context.ts, docs/how-it-works.md "What a run can look up and read"):
 *
 * - POST /runs/ticket, `{ key }`: the card of another ticket of the team, built from what its page
 *   reads (readFeatureDetail, with nothing started) and the ticket's kept history (its approved
 *   plan, its questions and answers). Only a ticket the run's person could open in the web app.
 * - POST /runs/repository, `{ name, why, pull? }`: a token that can only read one other repository
 *   in Settings, with where to clone it from and at what. A pull request's head only for one
 *   Autopilot holds for a ticket the run's person could open. The read is kept with the run's
 *   record first: one that cannot be kept is refused.
 *
 * A refusal is a 200 with `refused`, in words Claude can act on: the worker hands them on as they
 * are. Every failure of Linear, GitHub or the bucket is such words too, never an error.
 */

/** What Claude is told when Linear, GitHub or the bucket did not answer. */
export const NOT_NOW = "could not be read just now: go on without it, or ask the person.";

const refused = (words: string): HttpResponse => json(200, { refused: words } satisfies TicketLookup);

// --- whose tickets a run may read --------------------------------------------------------------

/**
 * The view a run reads by, at the door of another ticket's page: the one of the person it was
 * started for. That is its own Claude token's person, else the person linked to its ticket's
 * assignee as it started, else who sent it; without any, the assignee's Linear account and the
 * sender, as a member's view. "admin" when the person is an admin, or when Autopilot keeps no list
 * of members (no web app, no bucket, or the organization's members not granted): then only the
 * accounts set at install sign in, each an admin. "out" when the person may not sign in now.
 * Throws when the list of members or the run's record cannot be read.
 */
async function viewOfRun(deps: Deps, claims: CodeClaims): Promise<View | "admin" | "out"> {
  const web = deps.env.web.state === "on" ? deps.env.web.config : null;
  if (web === null || !deps.ui.team.objects) return "admin";
  const objects = deps.ui.development.writes;
  const record = objects ? readRunRecord((await objects.getJsonTagged(runRecordKey(claims.runId)))?.value ?? null, claims.runId) : null;
  const sender = record?.sentBy ?? null;
  const people = (await peopleNow(deps)).people;
  const byLogin = (login: string | null): number | null => {
    if (login === null) return null;
    const found = Object.entries(people).find(([, person]) => person.login.toLowerCase() === login.toLowerCase())?.[0];
    return found === undefined ? null : Number(found);
  };
  const id = claims.person ?? record?.owner?.person ?? (record?.owner?.linear ? null : byLogin(sender));
  if (id === null) return { everyone: false, linear: record?.owner?.linear ?? null, role: "member", person: null, login: sender };
  const entry = await letIn(deps, web, id);
  if ("refused" in entry) {
    if (entry.refused === "install-only") return "admin";
    if (entry.refused === "unread") throw new Error("the list of members could not be read");
    return "out";
  }
  if (entry.role === "admin") return "admin";
  const login = people[String(id)]?.login;
  return await doorView(deps, { id, role: entry.role, ...(login ? { login } : {}) });
}

/**
 * Null when the run may read the ticket: its person could open its page (the door of
 * /api/features/:key, run-door.ts, which holds reading as well as acting). Otherwise why not, in
 * words. Throws when Linear or the bucket cannot say.
 */
export async function whyNotOpen(deps: Deps, claims: CodeClaims, key: string): Promise<string | null> {
  const view = await viewOfRun(deps, claims);
  if (view === "admin") return null;
  if (view === "out") return `The person this run works for cannot open tickets in Autopilot now, so ${key} cannot be looked up. Ask the person if you need it.`;
  const assignee = await assigneeOfTicket(deps, key);
  const refusal = await refuseFor(deps, view, key, assignee);
  if (refusal === null) return null;
  const whose = (JSON.parse(refusal.body) as { assignee?: string }).assignee ?? "another person";
  return `${key} is ${whose}'s ticket, which the person this run works for cannot open in Autopilot, so it cannot be looked up here. Ask the person if you need it.`;
}

// --- the card ------------------------------------------------------------------------------------

/** How much of each piece of a card is kept, in characters. */
export const CARD_LIMITS = {
  text: 6_000,
  explanation: 3_000,
  plan: 3_000,
  answer: 1_500,
  answers: 12,
} as const;

/** Where a ticket stands in Autopilot, in the page's words (the web app's statusLabel). */
const STATUS_WORDS: Record<Status, string> = {
  queued: "Queued",
  agent_working: "Agent working",
  needs_you: "Needs you",
  failed: "Failed",
  blocked: "Blocked",
  merged: "Merged",
  done: "Done",
  cancelled: "Cancelled",
};

/** A piece of a card: credentials out, cut to `most`, saying so where it was cut. */
function piece(text: string, most: number, secrets: readonly string[]): string {
  const clean = redact(text, secrets).trim();
  return clean.length <= most ? clean : `${clean.slice(0, most).trimEnd()}\n(cut here: the rest is ${clean.length - most} characters longer)`;
}

/** Autopilot's kept explanation of one pull request, in lines. */
function explained(explanation: FixExplanation): string {
  return [
    ...(explanation.summary ? [explanation.summary] : []),
    `Before: ${explanation.problem}`,
    ...(explanation.now && explanation.now.length > 0 ? ["Now:", ...explanation.now.map((line) => `- ${line}`)] : []),
    ...(explanation.flow ? [`How it flows: ${explanation.flow}`] : []),
    ...(explanation.fix ? [explanation.fix] : []),
    ...(explanation.files.length > 0 ? ["Files:", ...explanation.files.map((file) => `- ${file.path}: ${file.note}`)] : []),
  ].join("\n");
}

/** What a card is made of: the ticket as Linear has it, its page, and its kept history. */
export interface CardParts {
  key: string;
  issue: { title: string; url: string; state: string | null; description: string } | null;
  /** Null: Autopilot holds no record of it. */
  detail: FeatureDetail | null;
  /** "unread": the history could not be read just now. */
  history: TicketHistory | null | "unread";
  /**
   * Its pictures and files, from its text and its attachments, by name and kind (core's
   * ticket-files.ts): the run fetches them with the tool's `files`. "unread": Linear could not say
   * just now. Left out or empty: none.
   */
  files?: readonly TicketFileSeen[] | "unread";
}

/** The most of a ticket's files a card names. */
const CARD_FILES = 40;

/**
 * A ticket's card, as the run's `ticket` tool answers it: text, every piece with credentials taken
 * out and cut to its limit, the whole within CONTEXT_LIMITS.card. Other people's words: the worker
 * hands it to Claude as data.
 */
export function ticketCard(parts: CardParts, secrets: readonly string[] = []): string {
  const { key, issue, detail } = parts;
  const lines: string[] = [];
  const title = detail?.title ?? issue?.title ?? "";
  lines.push(`${key}: ${piece(title, 300, secrets)}`);
  const url = detail?.url ?? issue?.url;
  if (url) lines.push(`Link: ${url}`);
  const state = detail?.state ?? issue?.state ?? null;
  if (state) lines.push(`In Linear: ${piece(state, 60, secrets)}`);
  // Worked: a run of Autopilot's, or a pull request, on its page. A ticket only labelled waits its first run.
  const worked = detail !== null && (detail.runs.length > 0 || detail.repos.some((row) => row.pull !== null || (row.earlier ?? []).length > 0));
  if (worked) lines.push(`In Autopilot: ${STATUS_WORDS[detail.status] ?? detail.status}`);
  else if (detail?.status === "queued") lines.push("In Autopilot: Queued. No run has started on it yet.");
  else lines.push("Autopilot holds no record of this ticket: it never worked it.");
  lines.push("", "The ticket's text:", issue ? piece(issue.description || "(no description)", CARD_LIMITS.text, secrets) : "(not read)");
  const { files } = parts;
  if (files === "unread") lines.push("", "Its pictures and files could not be read just now.");
  else if (files && files.length > 0) {
    lines.push("", `Its pictures and files, ${files.length} (from its text and its attachments):`);
    for (const file of files.slice(0, CARD_FILES)) lines.push(`- ${piece(file.name, 200, secrets)} (${file.kind}${file.from === "attachment" ? ", attached" : ""})`);
    if (files.length > CARD_FILES) lines.push(`- and ${files.length - CARD_FILES} more`);
    lines.push(`To open them, call the ticket tool again with this key and files: true: Autopilot fetches them into a read-only folder and names each file there.`);
  }
  if (detail && worked) {
    const explanations = detail.explanations?.pulls ?? [];
    const rows = detail.repos.flatMap((row) => [...(row.earlier ?? []).map((pull) => ({ repo: row.repo, pull, branch: null as string | null })), ...(row.pull ? [{ repo: row.repo, pull: row.pull, branch: row.pull.branch }] : [])]);
    lines.push("", rows.length > 0 ? "Its pull requests:" : "It has no pull request.");
    for (const row of rows) {
      const state = row.pull.state;
      lines.push(`- ${row.repo}: pull request #${row.pull.number} (${state})${row.branch ? `, branch ${row.branch}` : ""}, ${row.pull.url}`);
      const kept = explanations.find((one) => one.pull.url === row.pull.url)?.explanation ?? null;
      if (kept) lines.push(`  Autopilot's explanation of the change:\n  ${piece(explained(kept), CARD_LIMITS.explanation, secrets).replace(/\n/g, "\n  ")}`);
    }
    if (detail.explanations === null) lines.push("(Autopilot's explanations of its pull requests could not be read just now.)");
    if (detail.questions.length > 0) lines.push("", "It waits on these questions:", ...detail.questions.map((one) => `- ${piece(one, CARD_LIMITS.answer, secrets)}`));
  }
  const { history } = parts;
  if (history === "unread") lines.push("", "Its plan and its questions and answers could not be read just now.");
  else if (history) {
    if (history.plan) {
      const plan = history.plan;
      const text = [plan.plan.summary, ...plan.plan.steps.map((step, i) => `${i + 1}. ${step}`), ...(plan.plan.doneWhen ? [`Done when: ${plan.plan.doneWhen}`] : [])].join("\n");
      lines.push("", plan.auto ? `The plan Autopilot approved by itself, on ${plan.at.slice(0, 10)}:` : `The plan ${plan.by} approved on ${plan.at.slice(0, 10)}:`, piece(text, CARD_LIMITS.plan, secrets));
    }
    const asked = history.answered.filter((one) => one.ask.kind === "questions").slice(0, CARD_LIMITS.answers);
    if (asked.length > 0) {
      lines.push("", "Questions Claude asked on it, and the answers:");
      for (const one of asked) {
        const questions = one.ask.kind === "questions" ? one.ask.questions.map((question) => `Q: ${question.question}`) : [];
        const who = one.auto ? "Claude's recommended answer, taken by Autopilot" : one.by;
        lines.push(`- ${piece([...questions, `A (${who}, ${one.at.slice(0, 10)}): ${answerSummary(one.ask, one.answer)}`].join("\n"), CARD_LIMITS.answer, secrets).replace(/\n/g, "\n  ")}`);
      }
    }
  }
  const whole = lines.join("\n");
  const most = CONTEXT_LIMITS.card;
  return whole.length <= most ? whole : `${whole.slice(0, most - 80).trimEnd()}\n(cut here: the card is longer than ${most.toLocaleString("en-US")} characters)`;
}

/** The ticket's kept history (history.ts): its approved plan, its questions and answers. Null: none. Throws when it cannot be read. */
async function historyOf(deps: Deps, key: string, ticket: { title: string; description: string }): Promise<TicketHistory | null> {
  const objects = deps.ui.runs.sessions ?? null;
  if (!objects || typeof objects.getJson !== "function") return null;
  const ledger = readLedger(await objects.getJson(ledgerKey(key)), key);
  return handover(ledger, [], ticket, "");
}

/** POST /runs/ticket: the card of another ticket of the team, or why not. Never an error Claude cannot act on. */
export async function ticketLookup(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  const raw = isRecord(body) && typeof body.key === "string" ? body.key.trim().toUpperCase() : "";
  const team = deps.env.teamKey;
  if (!TICKET_KEY.test(raw)) return refused(`Give a ticket's key, such as ${team}-12.`);
  if (!isTeamTicketKey(raw, team)) return refused(`Only tickets of the team ${team} can be looked up: ${raw} is not one.`);
  if (raw === claims.issueKey) return refused(`${raw} is the ticket you are working on: it is given to you already.`);
  const { runTokenKey } = await deps.secrets();
  try {
    const why = await whyNotOpen(deps, claims, raw);
    if (why !== null) {
      deps.recent.note("POST /runs/ticket", `run ${claims.runId} may not read ${raw}: its person cannot open it`);
      return refused(why);
    }
    // The page's own read, with nothing started: no explanation, no task. Beside it, the names of
    // its pictures and files (ticket-files.ts), read without signed addresses: none is needed here.
    const linear = await deps.linear();
    const [read, files] = await Promise.all([
      readFeatureDetail(raw, deps, null),
      linear.ticketFiles
        ? linear.ticketFiles(raw).then(
            (found) => (found === null ? [] : seenOf(found.files)),
            (error: unknown) => {
              deps.recent.note("POST /runs/ticket", `${raw}'s pictures and files could not be read: ${safeReason(error)}`);
              return "unread" as const;
            },
          )
        : Promise.resolve([] as TicketFileSeen[]),
    ]);
    if (read.issue === null) return refused(`Linear has no ticket ${raw} in the team ${team}.`);
    const issue = { title: read.issue.title, url: read.issue.url, state: read.issue.stateName || null, description: read.issue.description };
    const history = await historyOf(deps, raw, { title: issue.title, description: issue.description }).catch((error: unknown) => {
      deps.recent.note("POST /runs/ticket", `${raw}'s history could not be read: ${safeReason(error)}`);
      return "unread" as const;
    });
    deps.recent.note("POST /runs/ticket", `run ${claims.runId} looked up ${raw}`);
    return json(200, { card: ticketCard({ key: raw, issue, detail: read.detail, history, files }, [runTokenKey]) } satisfies TicketLookup);
  } catch (error) {
    deps.recent.note("POST /runs/ticket", `run ${claims.runId}'s look at ${raw} failed: ${safeReason(error)}`);
    return refused(`${raw} ${NOT_NOW}`);
  }
}

// --- another repository ---------------------------------------------------------------------------

/** The repositories a run may read, as its refusals name them. */
const readable = (own: RepoTarget): string =>
  repositories()
    .filter((target) => target !== own)
    .map((target) => `${target.key} (${KIND_WORDS[target.kind]})`)
    .join(", ") || "none";

/** The other repositories in Settings, as a run's input lists them. */
export function otherRepositories(own: RepoTarget): OtherRepository[] {
  return repositories()
    .filter((target) => target !== own)
    .map((target) => ({ name: target.key, kind: target.kind, what: target.what }));
}

/**
 * POST /runs/repository: a token that reads one other repository of Settings and nothing else,
 * with where to clone it and at what, once the read is kept with the run. Or why not, in words.
 */
export async function repositoryRead(claims: CodeClaims, own: RepoTarget, body: unknown, deps: Deps): Promise<HttpResponse> {
  const asked = isRecord(body) && typeof body.name === "string" ? body.name.trim() : "";
  const why = whyOf(isRecord(body) ? body.why : undefined);
  const pull = isRecord(body) ? body.pull : undefined;
  if (why === null) return refused(`Say in one line, at most ${CONTEXT_LIMITS.why} characters, what you need to find out (why): a person reads it.`);
  if (pull !== undefined && !(typeof pull === "number" && Number.isSafeInteger(pull) && pull > 0 && pull < 1_000_000_000)) {
    return refused("pull must be the number of a pull request, or left out for the default branch.");
  }
  const wanted = asked.toLowerCase();
  const target = repositories().find((one) => one.key.toLowerCase() === wanted || one.name.toLowerCase() === wanted);
  if (!target) return refused(`There is no repository named "${asked.slice(0, 60)}" in Autopilot's settings. You may read: ${readable(own)}.`);
  if (target === own) return refused("That is your own repository: it is your working folder already.");
  try {
    const app = await deps.githubApp();
    const installation = await app.repoInstallationId(target.owner, target.name);
    if (installation === null) return refused(`The GitHub App is not installed on ${target.key}, so Autopilot cannot read it.`);
    if (pull !== undefined) {
      const record = await ownPullOf(deps, target.owner, target.name, pull as number, true);
      if (record === null || !isTeamTicketKey(record.ticket, deps.env.teamKey)) {
        return refused(`Pull request ${pull} of ${target.key} is not one Autopilot holds for a ticket, so it cannot be read. Look the ticket up to find its pull request, or read the default branch.`);
      }
      // Work that is not merged yet is its ticket's: read only where the run's person could open
      // that ticket, as a lookup of it. Another part of the run's own ticket is its own.
      if (record.ticket !== claims.issueKey && (await whyNotOpen(deps, claims, record.ticket)) !== null) {
        deps.recent.note("POST /runs/repository", `run ${claims.runId} may not read pull request ${pull} of ${target.key}: its person cannot open the ticket it is for`);
        return refused(`Pull request ${pull} of ${target.key} is for a ticket the person this run works for cannot open in Autopilot, so it cannot be read here. Read the default branch, or ask the person.`);
      }
    }
    // Contents, read, of this one repository: nothing else (PERMISSIONS in connectors' github.ts).
    const access = await app.createRepoToken(installation, [target.name], "read");
    const info = await deps.repo(access.token, target.owner, target.name).info();
    const ref: CopyRef = pull !== undefined ? { pull: pull as number } : { branch: info.defaultBranch };
    // Kept before the token goes out: a read that cannot be kept is not made.
    try {
      await keepRunRead(deps, claims.runId, { repo: `${target.owner}/${target.name}`, ref: refWord(ref), why, at: deps.now() });
    } catch (error) {
      deps.recent.note("POST /runs/repository", `run ${claims.runId}'s read of ${target.key} could not be kept, so it was refused: ${safeReason(error)}`);
      return refused(`Autopilot could not keep a record of this read just now, so ${target.key} is not given: go on without it, or ask the person.`);
    }
    deps.recent.note("POST /runs/repository", `run ${claims.runId} reads ${target.key} at ${refWord(ref)}, read-only`);
    const grant: RepositoryGrant = {
      name: target.key,
      owner: target.owner,
      repo: target.name,
      cloneUrl: info.cloneUrl,
      ref,
      token: access.token,
      expiresAt: access.expiresAt,
    };
    return json(200, grant);
  } catch (error) {
    deps.recent.note("POST /runs/repository", `run ${claims.runId}'s read of ${target.key} failed: ${safeReason(error)}`);
    return refused(`${target.key} ${NOT_NOW}`);
  }
}

// --- the tickets linked to a run's own ------------------------------------------------------------

/** Where a ticket stands in Autopilot, by Insights' row of it. */
export function standsOf(row: InsightsRow | undefined): LinkStands {
  if (!row || row.runs.length === 0) return "not_worked";
  if (row.merges.length > 0) return "merged";
  // Taken off Autopilot, or closed in Linear, with no run since: Autopilot works it no more.
  if (row.dropped && !row.runs.some((run) => (run.startedAt ?? 0) > row.dropped!.at)) return "not_worked";
  if (row.runs.some((run) => run.pr !== null)) return "pull_open";
  return "in_flight";
}

/**
 * The tickets linked to the run's own (RunInput.linked): what it is a part of, what blocks it and
 * what is related to it in Linear, and what it starts after in Autopilot (waits.ts), the team's
 * only, each once, at most CONTEXT_LIMITS.linked, with where each stands. Undefined when there
 * are none or they cannot be read: a list that cannot be read never holds a start back.
 */
export async function linkedTickets(deps: Deps, claims: { issueId: string; issueKey: string; runId: string }): Promise<LinkedTicket[] | undefined> {
  try {
    const linear = await deps.linear();
    const links: LinkedTickets = (linear.linkedTickets ? await linear.linkedTickets(claims.issueId) : { blockedBy: await linear.blockedBy(claims.issueId), related: [] as BlockingIssue[] }) ?? {
      blockedBy: [],
      related: [],
    };
    const waits = (await readWaitsOrNone(deps)).find((one) => one.issueId === claims.issueId || one.key === claims.issueKey)?.waits ?? [];
    const team = deps.env.teamKey;
    const linked: Omit<LinkedTicket, "stands">[] = [];
    const add = (key: string, title: string, how: LinkedTicket["how"]) => {
      if (key === claims.issueKey || !isTeamTicketKey(key, team) || linked.some((one) => one.key === key)) return;
      linked.push({ key, title: title.replace(/\s+/g, " ").trim().slice(0, 200), how });
    };
    // First the ticket it is a part of: where the whole feature, and often its design, is written down.
    if (links.parent && (links.parent.teamKey === team || links.parent.teamKey === "")) add(links.parent.identifier, links.parent.title, "parent");
    for (const one of links.blockedBy) if (one.teamKey === team || one.teamKey === "") add(one.identifier, one.title, "blocked_by");
    for (const one of waits) add(one.key, one.title, "started_after");
    for (const one of links.related) if (one.teamKey === team || one.teamKey === "") add(one.identifier, one.title, "related");
    if (linked.length === 0) return undefined;
    const objects = deps.ui.development.writes;
    const rows = objects ? (readInsightsRows((await objects.getJsonTagged(INSIGHTS_TICKETS_KEY))?.value ?? null)?.rows ?? []) : [];
    return linked.slice(0, CONTEXT_LIMITS.linked).map((one) => ({ ...one, stands: standsOf(rows.find((row) => row.key === one.key)) }));
  } catch (error) {
    deps.recent.note("GET /runs/input", `the tickets linked to ${claims.issueKey} could not be read, so run ${claims.runId} is told none: ${safeReason(error)}`);
    return undefined;
  }
}
