import { repositories, TRIGGER_LABEL, bindingsRefusal, canStart, isRecord, judge, mapTitleToRepo, repoFullName, type ClaudeChoice, type Role } from "@autopilot/core";
import { isDefaultPick, keepsPicks, pickIn, pickSlot, type PickSlot } from "./claude-choice";
import { safeReason } from "./errors";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { skillsFor } from "./skill-settings";
import { readPause } from "./store";
import { runLimit } from "./web/settings/runs-at-once";
import { notYours, ownView, sees, takeTicket } from "./web/team/mine";

/** Who sends a ticket: their account and their role. */
export type Taker = { id: number; login: string; role: Role };

/**
 * Home's Send button and the Send sheet: it puts the autopilot label on a ticket, as a person
 * would in Linear. Linear then tells the webhook, and the run starts as it always does. Nothing
 * else happens here, so a ticket sent from Home and one labelled in Linear take the same path.
 * It refuses a ticket a session cannot take, as Home's backlog judges it (see canStart): one a
 * person has in progress, one split into parts, infrastructure. A ticket that only lacks
 * details goes: Claude asks for them on the session page. And it refuses when the run could
 * not start now: while Autopilot is paused, or with every agent slot in use, when Settings
 * limits how many runs go at once.
 *
 * The send may pick the model and effort the ticket's runs use (`model`, `effort`), and one
 * of the repository's skills for them to load first (`skill`). They are kept before the label
 * goes on, so the run the label starts finds them. Left out, the default, and Claude decides
 * on a skill. A deployment without a bucket has nowhere to keep a pick: only the default is sent.
 * Two sends of one ticket at the same moment: one wins and keeps its pick (pickSlot), and the
 * other waits for it to end (SEND_WAIT_MS, at most SEND_WAITS times), then goes on as any send:
 * the ticket has the label (answered as sent already, now that it is), or it puts the label on
 * itself. A hold that outlasts the wait is refused, to be tried again in a moment: a send is
 * never answered "sent" on another's word, as the other may still fail.
 */

/** Why a pick is refused where there is nowhere to keep it: the Send sheet shows it as it is. */
export const NOWHERE_TO_KEEP =
  "This Autopilot has no bucket to keep a pick in, so a ticket can only be sent with the default model and effort.";

/** Every agent slot is in use: the answer names how many run, and the limit. */
export const BUSY = "busy";

/** A session cannot take the ticket: the answer gives the backlog's reason, such as "Infrastructure work". */
export const CANNOT_START = "the ticket cannot start";

/** How long a send waits before it looks again at another send's hold on the ticket. */
export const SEND_WAIT_MS = 500;
/** How many times it waits: a few seconds, well inside the function's minute. A send takes a second or two. */
export const SEND_WAITS = 10;

/** Another send of the ticket holds it, and did not end within the wait: try again in a moment. */
export const SENDING_ELSEWHERE = "another send of the ticket is under way";

/** The kinds of state a ticket is over in. Linear has a kind of its own for duplicates. */
export const CLOSED: readonly string[] = ["completed", "canceled", "duplicate"];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a text is the key of one of the team's tickets, such as ENG-123. */
export function isTeamTicketKey(key: unknown, team: string): key is string {
  return typeof key === "string" && new RegExp(`^${escaped(team)}-[1-9]\\d{0,6}$`).test(key);
}

/** Whether a ticket carries the autopilot label: it is with Autopilot. */
export const hasTriggerLabel = (names: readonly string[]) =>
  names.some((name) => name.trim().toLowerCase() === TRIGGER_LABEL);

/**
 * Why a session cannot take the ticket as Linear has it now, or null when it can: the
 * backlog's rules, as Home and the Send sheet judge the ticket. Figma's state is left out, as
 * it only ever asks for input, and a ticket that needs input starts. Saving a draft judges a
 * ticket it made earlier by this too, so the two refuse the same tickets.
 */
export function whyNotStart(ticket: {
  title: string;
  description: string;
  stateType?: string;
  children?: number;
}): string | null {
  const judged = judge({
    title: ticket.title,
    description: ticket.description,
    stateType: ticket.stateType ?? "",
    children: ticket.children ?? 0,
  });
  return canStart(judged) ? null : judged.reason;
}

/**
 * `body` is the request's body, read as JSON. `who` pressed the button: a member may send only
 * their own ticket or an unassigned one, and an unassigned one is assigned to them in Linear
 * before the label goes on (Team, step 2).
 */
export async function sendTicket(body: unknown, who: Taker, deps: Deps): Promise<HttpResponse> {
  const login = who.login;
  const team = deps.env.teamKey;
  const key = isRecord(body) ? body.ticket : undefined;
  if (!isTeamTicketKey(key, team)) {
    return json(400, { error: "name one of the team's tickets" });
  }
  const pick = pickIn(body);
  if (pick === null) return json(400, { error: "pick one of the models and effort levels" });
  if (!keepsPicks(deps) && !isDefaultPick(pick)) return json(400, { error: NOWHERE_TO_KEEP });

  // While Autopilot is paused the label would start nothing, and the ticket would say so.
  // Better to say it here, before anything is changed in Linear.
  try {
    if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
  } catch (error) {
    deps.recent.note("POST /api/send", `the pause switch could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  // Another send of the ticket that holds it, or kept its pick first, is waited on, and this
  // send goes on from what the ticket is then.
  for (let waits = 0; ; waits++) {
    const answer = await sendOnce(key, pick, who, deps);
    if (answer !== HELD) return answer;
    if (waits >= SEND_WAITS) return json(409, { error: SENDING_ELSEWHERE });
    await deps.sleep(SEND_WAIT_MS);
  }
}

/** Another send of the ticket holds it now. */
const HELD = Symbol("held");

/** One go at the send, from the pick's read: HELD when another send of the ticket holds it. */
async function sendOnce(key: string, pick: ClaudeChoice, who: Taker, deps: Deps): Promise<HttpResponse | typeof HELD> {
  const team = deps.env.teamKey;
  const login = who.login;
  // Read before the ticket is: see pickSlot.
  let slot: PickSlot;
  try {
    slot = await pickSlot(deps, key);
  } catch (error) {
    deps.recent.note("POST /api/send", `the model picked for ${key} could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (slot.held) return HELD;

  let linear: Awaited<ReturnType<Deps["linear"]>>;
  let issue: Awaited<ReturnType<typeof linear.getIssue>>;
  try {
    linear = await deps.linear();
    issue = await linear.getIssue(key);
  } catch (error) {
    deps.recent.note("POST /api/send", `Linear failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
  if (!issue || issue.teamKey !== team) return json(404, { error: "no such ticket" });
  // Another person's ticket: a member is told whose it is, and nothing is changed.
  if (who.role !== "admin" && issue.assignee) {
    const view = await ownView(deps, who);
    if (!sees(view, issue.assignee)) return notYours(issue.identifier, issue.assignee);
  }
  if (CLOSED.includes(issue.stateType ?? "")) {
    return json(409, { error: "the ticket is closed" });
  }
  if (hasTriggerLabel(issue.labels.map((label) => label.name))) {
    return json(200, { ok: true, already: true });
  }
  const reason = whyNotStart(issue);
  if (reason !== null) return json(409, { error: CANNOT_START, reason });

  // The judge is never the author: the pick is the author, against each repository's reviewers
  // the ticket may go to (the one its title pins, or any of them). Refused with the rule's sentence.
  const pinned = mapTitleToRepo(issue.title);
  // An imported skill's name is the outside world's word: the note below says only that one was picked.
  let imported = false;
  for (const target of pinned ? [pinned.target] : repositories()) {
    const settings = await skillsFor(deps, repoFullName(target));
    if (pick.skill !== undefined && (settings.imported ?? []).includes(pick.skill)) imported = true;
    const refused = bindingsRefusal({ ...settings.bindings, author: { model: pick.model, effort: pick.effort } }, settings.sameKindAllowed);
    if (refused !== null) return json(400, { error: refused });
  }

  // With every agent slot in use the run would not start: it would only say so on the
  // ticket. Better to say it here, and leave the ticket as it is.
  let running: number;
  try {
    running = await deps.launcher.countRunning();
  } catch (error) {
    deps.recent.note("POST /api/send", `ECS did not count the runs: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  const limit = await runLimit(deps, "POST /api/send");
  if (limit !== null && running >= limit) return json(409, { error: BUSY, running, limit });

  let held: Awaited<ReturnType<PickSlot["keep"]>>;
  try {
    held = await slot.keep(pick, login);
  } catch (error) {
    deps.recent.note("POST /api/send", `the model picked for ${key} could not be kept: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  // Another send of the ticket kept its pick first: it holds the ticket now, and is waited on.
  if (held === null) return HELD;

  try {
    // An unassigned ticket is the sender's from now on: assigned to them first, so the run that
    // the label starts is theirs (web/team/mine.ts).
    await takeTicket(deps, who, issue);
    if (!(await linear.addLabel(issue.id, team, TRIGGER_LABEL))) {
      deps.recent.note("POST /api/send", `refused ${key}: no ${TRIGGER_LABEL} label in ${team}`);
      return json(409, { error: `the team has no ${TRIGGER_LABEL} label` });
    }
  } catch (error) {
    deps.recent.note("POST /api/send", `Linear failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  } finally {
    await held.letGo();
  }

  // The next look at Home shows the ticket with Autopilot.
  deps.webMemory.home = undefined;
  deps.recent.note(
    "POST /api/send",
    `${login} sent ${key}, on ${pick.model} at ${pick.effort} effort${pick.skill ? (imported ? ", with an imported skill" : `, with the skill ${pick.skill}`) : ""}`,
  );
  return json(200, { ok: true });
}
