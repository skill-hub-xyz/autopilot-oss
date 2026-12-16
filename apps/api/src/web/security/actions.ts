import {
  repositories,
  SECURITY_LIMITS,
  SECURITY_SAID,
  SEND_SAID,
  checkFindingState,
  checkFindingTicket,
  checkSendFindings,
  isRecord,
  repoFullName,
  type RepoTarget,
  type Role,
  type SentRepo,
} from "@autopilot/core";
import {
  canSend,
  isOpenNow,
  moveByPerson,
  repoIdOfFinding,
  ticketDone,
  toDetail,
  withEvent,
  withTicket,
  withoutDoneTicket,
  type KeptFinding,
  type KeptTicket,
  type MayAct,
} from "@autopilot/core/security";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json } from "../../http";
import type { Deps } from "../../ports";
import { BUSY, CANNOT_START, sendTicket, type Taker } from "../../send";
import { ticketIdFor } from "../ops/linear-tickets";
import type { WebRoute } from "../route";
import { changeFinding, changeFindings } from "./apply";
import { ticketStatusOf, watchTicket } from "./fix-loop";
import { answering, readFindings, refuse } from "./store";
import { severalText, ticketText } from "./ticket-text";

/**
 * What a person does with a finding.
 *
 * POST /api/security/findings/:id/ticket  FindingTicketRequest, answers FindingTicketResult
 * POST /api/security/findings/:id/state   FindingStateRequest, answers FindingDetail
 * POST /api/security/send                 SendFindingsRequest, answers SendFindingsResult
 *
 * The bodies are checked by the contract's own checks (checkFindingTicket, checkFindingState),
 * the finding moves through state.ts (withTicket, moveByPerson), which gives the contract's
 * sentence when it may not, and it is kept through changeFinding or changeFindings.
 *
 * A ticket is made in Linear the one way Autopilot makes tickets (deps.ui.ops.tickets), under an
 * id made from the fix it is for: the repository, the findings' fixKey, and when the oldest of
 * them became open this time. So a double click, two people at once, the ticket rule and a
 * person, or a retry after Linear failed half way, all name one ticket; and a finding that was
 * fixed and is seen again gets a ticket of its own. Every open finding that the same change
 * fixes is given the ticket. "Create and start" then sends it to Autopilot exactly as the Send
 * sheet does (send.ts), which only works for a repository Autopilot's coding runs work on.
 *
 * Send to Autopilot, from the list, does the same for findings a person ticked: one ticket for
 * each repository, carrying every ticked finding still open without a ticket at work on it and
 * every such finding the same changes fix, then sent to Autopilot (sendFindings). One fix names
 * the very ticket the finding's page would; several fixes name one made from the repository,
 * the set of fixes and when the oldest of them became open this time. A finding whose ticket is
 * done with it (ticketDone: the run's pull request was merged, and the scan after still saw it)
 * may be sent again, and its ticket and pull request go to its history; its new ticket's id
 * names the old ones too, so it is a ticket of its own and never the old one named again. A
 * ticket names everything it carries: of several fixes, only those its text holds (the most
 * severe first, severalText) are given it, and the rest are left as they were, counted as notFit,
 * to be sent next. A ticked finding whose fix has a ticket at work joins that one, as on its page.
 */

const DAY_MS = 86_400_000;
const iso = (now: number) => new Date(now).toISOString();

/** How long a risk is accepted for when the request names no day. */
export const DEFAULT_ACCEPT_DAYS = 90;

/** The repository, when Autopilot's coding runs work on it: only then can a ticket be started here. */
export function workableRepo(fullName: string): RepoTarget | undefined {
  const name = fullName.toLowerCase();
  return repositories().find((target) => repoFullName(target).toLowerCase() === name);
}

/**
 * What the person at the screen may do with a finding. Everyone signed in may make a ticket; a
 * ticket can be sent to Autopilot only for a repository Autopilot works on. Accepting a risk or
 * dismissing a finding (and taking either back) is an admin's call. A finding's page uses this too.
 */
export const mayActOn = (finding: Pick<KeptFinding, "repo">, role: Role): MayAct => ({
  act: true,
  start: workableRepo(finding.repo) !== undefined,
  whyNot: null,
  settle: role === "admin",
});

/** The words said when a ticket cannot be started here. */
export const notWorkable = (repo: string): string =>
  `Autopilot does not work on ${repo}, so this ticket cannot be started here. It is in Linear for a person to pick up.`;

export interface TicketAsk {
  findingId: string;
  /** Who asked, by login. Null: the rule in Settings did. */
  by: string | null;
  /** The web app's address, for the links in the description. Null: none. */
  origin: string | null;
}

/** A finding with its ticket, or the contract's sentence for why not. */
export type TicketMade = { finding: KeptFinding; ticket: KeptTicket; made: boolean } | { refused: string };

/**
 * The id of the ticket for these findings, the same whichever way it is asked for: their fixes,
 * when the oldest of them became open this time (a finding fixed and seen again is a new fix), and
 * the tickets done with any of them, so that the new ticket is never the old one again.
 */
function ticketIdOf(repoId: number, members: readonly KeptFinding[]): string {
  const keys = [...new Set(members.map((one) => one.fixKey))].sort();
  const since = members.map((one) => one.openedAt).sort()[0] ?? "";
  const done = [...new Set(members.filter(ticketDone).map((one) => one.ticket!.id))].sort();
  const after = done.length > 0 ? `/after/${done.join(",")}` : "";
  return ticketIdFor(
    keys.length === 1 ? `security/${repoId}/${keys[0]}/${since}${after}` : `security/${repoId}/fixes/${keys.join(",")}/${since}${after}`,
  );
}

/**
 * A finding given a ticket, its done ticket and pull request left to its history. As it is when it
 * has this very ticket already (asked twice at once); null when it cannot be sent (canSend).
 */
function givenTicket(one: KeptFinding, ticket: KeptTicket, at: number): KeptFinding | null {
  if (one.ticket?.id === ticket.id) return one;
  if (!canSend(one, at)) return null;
  const given = withTicket(withoutDoneTicket(one), ticket, at);
  return typeof given === "string" ? null : given;
}

/**
 * Makes the ticket for a finding, and every open finding the same change fixes, and keeps it on
 * them. A finding whose fellows have a ticket already gets theirs, and Linear is not asked.
 * Throws UpstreamError when Linear cannot make the ticket: nothing is kept then, and asking
 * again names the same ticket.
 */
export async function ticketFinding(deps: Deps, ask: TicketAsk): Promise<TicketMade> {
  const repoId = repoIdOfFinding(ask.findingId);
  if (repoId === null) return { refused: SECURITY_SAID.noFinding };
  const doc = await readFindings(deps, repoId);
  const finding = doc.findings.find((one) => one.id === ask.findingId);
  if (!finding) return { refused: SECURITY_SAID.noFinding };
  const now = deps.now();
  // A ticket done with it is no ticket: it is sent again, as the list's tick box does (canSend).
  if (finding.ticket && !ticketDone(finding)) {
    // Its place on the fix loop's list may not have been written when it was made.
    if (workableRepo(finding.repo)) await watchTicket(deps, { repoId, repo: finding.repo, ticketId: finding.ticket.id, key: finding.ticket.key });
    return { refused: SECURITY_SAID.hasTicket };
  }
  if (!isOpenNow(finding, now)) return { refused: SECURITY_SAID.notOpen };

  const group = doc.findings.filter((one) => one.fixKey === finding.fixKey && isOpenNow(one, now));
  // A ticket that is done with its findings is no ticket to join.
  const held = group.find((one) => one.ticket !== null && !ticketDone(one))?.ticket ?? null;
  let ticket: KeptTicket;
  let made = false;
  if (held) {
    ticket = { ...held, at: iso(now), by: ask.by };
  } else {
    const members = group.filter((one) => canSend(one, now));
    const id = ticketIdOf(repoId, members);
    const text = ticketText(members, { target: workableRepo(finding.repo), origin: ask.origin, byRule: ask.by === null });
    try {
      const created = await deps.ui.ops.tickets.create({ id, teamKey: deps.env.teamKey, ...text });
      ticket = { id, key: created.key, url: created.url, at: iso(now), by: ask.by, started: false };
      made = created.made;
    } catch (error) {
      deps.recent.note("security", `Linear could not make the ticket for ${ask.findingId}: ${safeReason(error)}`);
      throw new UpstreamError("Linear", error);
    }
  }

  let mine: KeptFinding | string = SECURITY_SAID.noFinding;
  const outcome = await changeFindings(deps, repoId, (findings, at) => {
    const current = findings.find((one) => one.id === ask.findingId);
    if (!current) return (mine = SECURITY_SAID.noFinding);
    // Asked twice at once: the other call kept this very ticket. That is the answer.
    const given = givenTicket(current, ticket, at);
    if (given === null) return (mine = current.ticket && !ticketDone(current) ? SECURITY_SAID.hasTicket : SECURITY_SAID.notOpen);
    const kept = (mine = given);
    return findings.map((one) => {
      if (one.id === kept.id) return kept;
      if (one.fixKey !== kept.fixKey) return one;
      return givenTicket(one, ticket, at) ?? one;
    });
  });
  if (typeof outcome === "string") {
    // The finding changed meanwhile. The ticket stays in Linear, and is named again when asked for.
    deps.recent.note("security", `${ticket.key} was made but not kept on ${ask.findingId}: ${outcome}`);
    return { refused: outcome };
  }
  const kept = mine as unknown as KeptFinding;
  if (workableRepo(kept.repo)) {
    await watchTicket(deps, { repoId, repo: kept.repo, ticketId: ticket.id, key: ticket.key });
  }
  return { finding: kept, ticket, made };
}

/** What the Send sheet's answer means, in words for the finding's page. Null: it was sent. */
function whyNotSent(statusCode: number, body: unknown): string | null {
  if (statusCode === 200) return null;
  const said = isRecord(body) ? body : {};
  const error = typeof said.error === "string" ? said.error : "";
  if (error === BUSY) {
    return `Every agent slot is in use (${String(said.running)} of ${String(said.limit)}). Send it once one is free.`;
  }
  if (error === CANNOT_START) return `Autopilot cannot take this ticket: ${String(said.reason ?? "its rules say no")}.`;
  if (error === "upstream") return `${String(said.connector ?? "A service")} could not be asked. Start it again in a moment.`;
  if (error === "no such ticket") return "Linear does not show the ticket yet. Start it again in a moment.";
  return error ? `${error[0]!.toUpperCase()}${error.slice(1)}.` : "Autopilot could not start the ticket.";
}

/** Sends a ticket to Autopilot as the Send sheet does: the label goes on, and the run starts as for any ticket. */
async function startTicket(deps: Deps, key: string, who: Taker): Promise<string | null> {
  const answer = await sendTicket({ ticket: key }, who, deps);
  let body: unknown = null;
  try {
    body = JSON.parse(answer.body);
  } catch {
    // Said below in plain words.
  }
  return whyNotSent(answer.statusCode, body);
}

/**
 * Notes on every finding of the ticket, in its repository, that it was sent to Autopilot. The
 * findings as they are then; null when that could not be kept, which is noted.
 */
async function markStarted(deps: Deps, repoId: number, ticket: KeptTicket, login: string): Promise<KeptFinding[] | null> {
  try {
    const outcome = await changeFindings(deps, repoId, (findings, at) =>
      findings.map((one) =>
        one.ticket?.id === ticket.id && !one.ticket.started
          ? withEvent(
              { ...one, ticket: { ...one.ticket, started: true } },
              { at: iso(at), kind: "ticket", text: `Ticket ${ticket.key} sent to Autopilot`, by: login, url: ticket.url },
            )
          : one,
      ),
    );
    if (typeof outcome !== "string") return outcome;
  } catch (error) {
    deps.recent.note("security", `that ${ticket.key} was sent could not be kept on its findings: ${safeReason(error)}`);
  }
  return null;
}

export const makeTicket: WebRoute["handle"] = (call) =>
  answering(async () => {
    const { deps } = call;
    const checked = checkFindingTicket(call.body);
    if (!checked.ok) return json(400, { error: checked.why });
    const login = call.who.login;
    const role = call.who.role;
    const made = await ticketFinding(deps, { findingId: call.params.id ?? "", by: login, origin: call.web.origin });
    if ("refused" in made) return refuse(made.refused);

    let finding = made.finding;
    let started = false;
    let notStarted: string | null = null;
    if (checked.value.start) {
      if (!workableRepo(finding.repo)) {
        notStarted = notWorkable(finding.repo);
      } else {
        notStarted = await startTicket(deps, made.ticket.key, call.who);
        started = notStarted === null;
        if (started) {
          const marked = await markStarted(deps, finding.repoId, made.ticket, login);
          finding = marked?.find((one) => one.id === finding.id) ?? finding;
        }
      }
    }
    deps.recent.note(
      "security",
      `${login} ${made.made ? "made" : "was given"} ${made.ticket.key} for ${finding.id}` +
        (checked.value.start ? (started ? ", and sent it to Autopilot" : `; not started: ${notStarted}`) : ""),
    );
    const now = deps.now();
    return json(200, {
      finding: toDetail(finding, now, mayActOn(finding, role), ticketStatusOf(finding)),
      started,
      notStarted: notStarted === null ? null : notStarted.slice(0, SECURITY_LIMITS.step),
    });
  });

/** Said when a finding the ticket would carry got another ticket, or stopped being open, while it was made. */
export const SEND_CHANGED = "Some of these findings changed while the ticket was being made. Send them again.";

/** Said when ticked findings could not be given the ticket already at work on their fix. */
export const JOIN_NOT_KEPT = "The findings could not be added to the ticket already at work on their fix. Send again in a moment.";

/** What one repository's part of a Send to Autopilot asks for. */
interface SendAsk {
  repoId: number;
  /** The ticked findings of the repository, by id. */
  ids: readonly string[];
  login: string;
  /** Who pressed Send: the ticket is theirs once sent, as any sent ticket is. */
  who: Taker;
  origin: string | null;
}

/**
 * One repository's part of a Send to Autopilot: one ticket for the ticked findings still to be
 * sent and their fellows, kept on each, followed by the fix loop, and sent to Autopilot. It never
 * throws: what fails is said in the answer, and nothing is half kept. Null: the repository has no
 * findings kept at all, so the ids name nothing.
 */
async function sendRepo(deps: Deps, ask: SendAsk): Promise<SentRepo | null> {
  const doc = await readFindings(deps, ask.repoId);
  const repo = doc.repo || doc.findings[0]?.repo || "";
  if (!repo) return null;
  const now = deps.now();
  const answer: SentRepo = { repo, outcome: "none", ticket: null, findings: 0, fellows: 0, why: null, hasTicket: 0, notOpen: 0, notFit: 0 };
  const byId = new Map(doc.findings.map((one) => [one.id, one]));
  /** A ticket at work on the fix, which a finding of it that has none joins, as on its page. */
  const working = (fixKey: string) =>
    doc.findings.find((one) => one.fixKey === fixKey && one.ticket !== null && !ticketDone(one) && isOpenNow(one, now))?.ticket ?? null;
  const fresh: KeptFinding[] = [];
  const joiners = new Map<string, KeptTicket>();
  for (const id of ask.ids) {
    const finding = byId.get(id);
    if (!finding || !isOpenNow(finding, now)) answer.notOpen += 1;
    else if (!canSend(finding, now)) answer.hasTicket += 1;
    else if (working(finding.fixKey) !== null) {
      // A ticket at work on its fix: it joins that one, as on its own page, its done ticket to its history.
      joiners.set(id, working(finding.fixKey)!);
    } else fresh.push(finding);
  }
  const target = workableRepo(repo);
  if (!target) return { ...answer, hasTicket: answer.hasTicket + joiners.size, why: notWorkable(repo) };

  if (joiners.size > 0) {
    const joined = await joinWorking(deps, { repoId: ask.repoId, repo }, joiners);
    if (joined === null) return { ...answer, why: JOIN_NOT_KEPT };
    answer.hasTicket += joined.size;
    // One whose ticket at work was let go meanwhile goes in a ticket of its own, as any other.
    for (const id of [...joiners.keys()]) {
      if (joined.has(id)) continue;
      joiners.delete(id);
      fresh.push(byId.get(id)!);
    }
  }
  // Every finding still to be sent that the same changes fix goes in the ticket too.
  const sendable = (fixKey: string) => doc.findings.filter((one) => one.fixKey === fixKey && canSend(one, now) && !joiners.has(one.id));
  const asked = [...new Set(fresh.map((one) => one.fixKey))].map(sendable).filter((group) => group.length > 0);
  if (asked.length === 0) return answer;

  // Several fixes: the ticket names as many as its text holds, the most severe first, and carries
  // only those. The rest are left as they are, to be sent next. One fix is named whatever its size.
  const several = asked.length > 1 ? severalText(asked, { target, origin: ask.origin }) : null;
  const named = several === null ? asked : several.named.length > 0 ? several.named : asked.slice(0, 1);
  const members = named.flat();
  const keys = [...new Set(members.map((one) => one.fixKey))].sort();
  const carriedKeys = new Set(keys);
  answer.notFit = fresh.filter((one) => !carriedKeys.has(one.fixKey)).length;
  const id = ticketIdOf(ask.repoId, members);
  const text =
    keys.length === 1 || several === null
      ? ticketText(members, { target, origin: ask.origin, byRule: false })
      : { title: several.title, description: several.description };
  let ticket: KeptTicket;
  try {
    const created = await deps.ui.ops.tickets.create({ id, teamKey: deps.env.teamKey, ...text });
    ticket = { id, key: created.key, url: created.url, at: iso(now), by: ask.login, started: false };
  } catch (error) {
    deps.recent.note("security", `Linear could not make the ticket for ${members.length} findings in ${repo}: ${safeReason(error)}`);
    return { ...answer, outcome: "notMade" };
  }

  const ticked = new Set(ask.ids);
  const memberIds = new Set(members.map((one) => one.id));
  let carried = { all: 0, fellows: 0 };
  let kept: KeptFinding[] | string;
  try {
    // All or nothing: the ticket's text names every member, so one that got a ticket or stopped
    // being open meanwhile keeps the ticket from every one of them.
    kept = await changeFindings(deps, ask.repoId, (findings, at) => {
      carried = { all: 0, fellows: 0 };
      const next = findings.map((one) => {
        if (!memberIds.has(one.id)) return one;
        // Asked twice at once: the other call kept this very ticket.
        const given = givenTicket(one, ticket, at);
        if (given === null) return one;
        carried.all += 1;
        if (!ticked.has(one.id)) carried.fellows += 1;
        return given;
      });
      return carried.all === memberIds.size ? next : SEND_CHANGED;
    });
  } catch (error) {
    // Nothing was kept. The ticket stays in Linear, and is named again when sent again.
    deps.recent.note("security", `${ticket.key} was made but not kept on its findings in ${repo}: ${safeReason(error)}`);
    return { ...answer, outcome: "notMade", why: "The ticket could not be kept on the findings. Send again in a moment." };
  }
  if (typeof kept === "string") {
    // The ticket stays in Linear, not started; the findings are as they were.
    deps.recent.note("security", `${ticket.key} was made but not kept, nor started: its findings changed meanwhile in ${repo}`);
    return { ...answer, why: SEND_CHANGED };
  }
  await watchTicket(deps, { repoId: ask.repoId, repo, ticketId: ticket.id, key: ticket.key });
  const made = { ...answer, ticket: { key: ticket.key, url: ticket.url }, findings: carried.all, fellows: carried.fellows };
  const notStarted = await startTicket(deps, ticket.key, ask.who);
  if (notStarted !== null) return { ...made, outcome: "notStarted", why: notStarted.slice(0, SECURITY_LIMITS.step) };
  await markStarted(deps, ask.repoId, ticket, ask.login);
  return { ...made, outcome: "sent" };
}

/**
 * Gives ticked findings the ticket already at work on their fix, as their own page would: only
 * while another open finding of the fix still holds it, not done with it, as the findings are at
 * the write. Each ticket joined is put on the fix loop's list. Answers the ids that joined; null
 * when the write failed, and nothing was kept. Never throws.
 */
async function joinWorking(
  deps: Deps,
  where: { repoId: number; repo: string },
  joiners: ReadonlyMap<string, KeptTicket>,
): Promise<Set<string> | null> {
  let joined = new Set<string>();
  const tickets = new Map<string, KeptTicket>();
  try {
    const kept = await changeFindings(deps, where.repoId, (findings, at) => {
      joined = new Set();
      tickets.clear();
      const held = (one: KeptFinding, ticket: KeptTicket) =>
        findings.some(
          (other) => other.id !== one.id && other.fixKey === one.fixKey && other.ticket?.id === ticket.id && !ticketDone(other) && isOpenNow(other, at),
        );
      const next = findings.map((one) => {
        const ticket = joiners.get(one.id);
        if (!ticket || !held(one, ticket)) return one;
        // A done ticket goes to its history; any other ticket got meanwhile stays.
        const given = givenTicket(one, { ...ticket, at: iso(at) }, at);
        if (given === null) return one;
        joined.add(one.id);
        tickets.set(ticket.id, ticket);
        return given;
      });
      return joined.size > 0 ? next : "none to join";
    });
    if (typeof kept === "string") return new Set();
  } catch (error) {
    deps.recent.note("security", `ticked findings could not join the tickets at work on their fixes: ${safeReason(error)}`);
    return null;
  }
  for (const ticket of tickets.values()) await watchTicket(deps, { ...where, ticketId: ticket.id, key: ticket.key });
  return joined;
}

/**
 * POST /api/security/send: the findings a person ticked in the list, sent to Autopilot, one
 * ticket for each repository (sendRepo), one repository after another so the agent slots are
 * counted as each is taken. One repository that fails stops none of the others.
 */
export const sendFindings: WebRoute["handle"] = (call) =>
  answering(async () => {
    const { deps } = call;
    const checked = checkSendFindings(call.body);
    if (!checked.ok) return json(400, { error: checked.why });
    const byRepo = new Map<number, string[]>();
    let unknown = 0;
    for (const id of checked.value.ids) {
      const repoId = repoIdOfFinding(id);
      if (repoId === null) unknown += 1;
      else byRepo.set(repoId, [...(byRepo.get(repoId) ?? []), id]);
    }
    if (byRepo.size > SECURITY_LIMITS.sendRepos) return json(400, { error: SEND_SAID.tooManyRepos });
    const login = call.who.login;
    const repos: SentRepo[] = [];
    for (const [repoId, ids] of byRepo) {
      const told = await sendRepo(deps, { repoId, ids, login, who: call.who, origin: call.web.origin });
      if (told === null) unknown += ids.length;
      else repos.push(told);
    }
    if (repos.length === 0) return refuse(SECURITY_SAID.noFinding);
    // Ids that name no finding at all are no longer open: said with the first repository's.
    if (unknown > 0) repos[0] = { ...repos[0]!, notOpen: repos[0]!.notOpen + unknown };
    deps.recent.note(
      "security",
      `${login} sent ${checked.value.ids.length} findings to Autopilot: ` +
        repos.map((one) => `${one.repo} ${one.outcome}${one.ticket ? ` ${one.ticket.key}` : ""}`).join("; "),
    );
    return json(200, { repos });
  });

/** The day that many days after `today`, both YYYY-MM-DD in UTC. */
const daysAfter = (today: string, days: number): string =>
  new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export const moveFinding: WebRoute["handle"] = (call) =>
  answering(async () => {
    const { deps } = call;
    const today = iso(deps.now()).slice(0, 10);
    // A risk accepted with no day named is accepted for 90 days.
    const body =
      isRecord(call.body) && call.body.state === "accepted" && call.body.until === undefined
        ? { ...call.body, until: daysAfter(today, DEFAULT_ACCEPT_DAYS) }
        : call.body;
    const checked = checkFindingState(body, today);
    if (!checked.ok) return json(400, { error: checked.why });
    const login = call.who.login;
    const id = call.params.id ?? "";
    const moved = await changeFinding(deps, id, (finding, now) => moveByPerson(finding, checked.value, login, now));
    if (typeof moved === "string") return refuse(moved);
    const request = checked.value;
    deps.recent.note(
      "security",
      request.state === "accepted"
        ? `${login} accepted the risk of ${id} until ${request.until}`
        : request.state === "dismissed"
          ? `${login} dismissed ${id} as not a problem`
          : `${login} took ${id} back to new`,
    );
    return json(200, toDetail(moved, deps.now(), mayActOn(moved, call.who.role), ticketStatusOf(moved)));
  });
