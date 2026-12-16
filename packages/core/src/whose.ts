/**
 * Whose a ticket is: one rule for every screen (Home and the lists, Insights, Usage, Settings,
 * Team's columns, Insights' table of people; docs/design/README.md, "Whose tickets a screen shows").
 *
 * 1. The person linked to the ticket's Linear assignee (Settings, Team). A ticket assigned to a
 *    Linear account nobody in the team is linked to is nobody's: its assignee is someone else.
 * 2. With no assignee, the person who sent it: who pressed Send, or, for a run started by the
 *    Linear label, the person its assignee was linked to as it started.
 * 3. With no sender either, the person linked to the Linear account that created it.
 * 4. With none of these, nobody: it counts under Everyone only.
 *
 * A run belongs to its ticket's person. Work with no ticket belongs to whoever started it, when
 * that is known (a task on a person's own Claude plan is theirs), or nobody.
 *
 * Browser-safe and pure.
 */

/** A person of the team as the rule needs them: by GitHub's number, with the Linear account linked to them. */
export interface TeamLink {
  id: number;
  login: string;
  name: string | null;
  /** Linear's id for the account linked to them. Null: none. */
  linear: string | null;
}

/** What is known of a ticket for the rule. */
export interface TicketWho {
  /** Linear's id for the account it is assigned to. Null: nobody. Undefined: not known (a row from before it was kept). */
  assignee: string | null | undefined;
  /** Who sent it (a GitHub login), as its first run with one says. Null: not recorded. */
  sender: string | null;
  /** Linear's id for the account that created it. Null: no person. Undefined: not known (a row from before it was kept). */
  creator?: string | null | undefined;
}

/**
 * The person a ticket or a run is. `id` is null only for a sender the team does not list (someone
 * since removed): they are still who sent it, told apart by login.
 */
export interface Owner {
  id: number | null;
  login: string;
  name: string | null;
}

const lower = (text: string | null | undefined) => (text ?? "").toLowerCase();

/** The team, looked up by Linear account, by login and by GitHub id. */
export interface TeamIndex {
  byLinear: Map<string, TeamLink>;
  byLogin: Map<string, TeamLink>;
  byId: Map<number, TeamLink>;
}

export function teamIndex(team: readonly TeamLink[]): TeamIndex {
  const byLinear = new Map<string, TeamLink>();
  const byLogin = new Map<string, TeamLink>();
  const byId = new Map<number, TeamLink>();
  for (const one of team) {
    if (one.linear) byLinear.set(one.linear, one);
    byLogin.set(lower(one.login), one);
    byId.set(one.id, one);
  }
  return { byLinear, byLogin, byId };
}

const ownerOf = (one: TeamLink): Owner => ({ id: one.id, login: one.login, name: one.name });

/** The rule. Null: nobody's. */
export function whoseTicket(ticket: TicketWho, team: TeamIndex | readonly TeamLink[]): Owner | null {
  const index = Array.isArray(team) ? teamIndex(team) : (team as TeamIndex);
  if (ticket.assignee) {
    const linked = index.byLinear.get(ticket.assignee);
    return linked ? ownerOf(linked) : null;
  }
  if (ticket.sender) {
    const sender = index.byLogin.get(lower(ticket.sender));
    return sender ? ownerOf(sender) : { id: null, login: ticket.sender, name: null };
  }
  const creator = ticket.creator ? index.byLinear.get(ticket.creator) : undefined;
  return creator ? ownerOf(creator) : null;
}

/** Whether an owner is this person: by GitHub id when both have one, else by login. */
export function isOwner(owner: Owner | null, person: { id?: number | null; login: string }): boolean {
  if (owner === null) return false;
  if (owner.id !== null && person.id !== undefined && person.id !== null) return owner.id === person.id;
  return lower(owner.login) === lower(person.login);
}

/** A ticket's runs as the rule reads them: oldest first, each with who sent or started it. */
export interface RunWho {
  sentBy: string | null;
  /** Who started it: the sender, or for a run from the Linear label the person linked to its assignee then. */
  startedBy?: string | null;
}

/** Who sent a ticket: the first of its runs, oldest first, that says who sent or started it. Null: none says. */
export function senderOfRuns(runs: readonly RunWho[]): string | null {
  for (const run of runs) {
    const who = run.sentBy ?? run.startedBy ?? null;
    if (who) return who;
  }
  return null;
}

/** Each ticket's person by the rule, from what Insights keeps of each ticket. Nobody's tickets map to null. */
export function ticketOwners(rows: readonly { key: string; assignee?: string | null; creator?: string | null; runs: readonly RunWho[] }[], team: readonly TeamLink[]): Map<string, Owner | null> {
  const index = teamIndex(team);
  const out = new Map<string, Owner | null>();
  for (const row of rows) out.set(row.key, whoseTicket({ assignee: row.assignee, sender: senderOfRuns(row.runs), creator: row.creator }, index));
  return out;
}

/** The words for nobody's tickets and work, wherever a row or a part stands for them. */
export const NOBODY_WORDS = "Not anyone's";
/** Beside them in a table: why they are nobody's. */
export const NOBODY_WHY = "unassigned, nobody sent them, and their creator isn't in the team";
