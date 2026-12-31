/**
 * Team, step 1: who may use Autopilot, each one's role, and each one's Linear account
 * (docs/design/README.md, Settings, Team). People come from the GitHub organization Autopilot's
 * App is installed on: its owners are admins, every other member is a member, and the accounts
 * set at install are always admins. Roles are changed in GitHub only.
 * Browser-safe: types only.
 */
import type { OwnClaudeToken } from "../claude-plan";
import type { PersonGitHub } from "../github-person";
import type { Role } from "../web";
import type { PlanWindow } from "../usage-plans";
import type { SignInKind } from "../usage-view";

/** A person in the Linear team Autopilot works on, as Linear has them. */
export interface LinearPerson {
  /** Linear's id for the user. */
  id: string;
  name: string;
  /** Null when Linear does not give it. */
  email: string | null;
  avatarUrl: string | null;
}

/**
 * How a person's Linear account was linked. Autopilot matches it from what GitHub and Linear say
 * of the person (matchPeople in apps/api/src/web/team/match.ts): "email", "name" or "login" is
 * what the match rests on. "admin": an admin set it, named in `by`; no match ever replaces it.
 * "self": they picked it themselves, before matching; checked again by the matching, which keeps
 * it as a match when it agrees and takes it off when it does not.
 */
export type LinearLinkHow = "email" | "name" | "login" | "admin" | "self";

/** How sure a match is. "sure": a verified email. "likely": anything else that matched. */
export type MatchConfidence = "sure" | "likely";

/**
 * What a match rests on. "verified-email", "public-email", "commit-email": that email of the
 * person's on GitHub is their Linear account's. "name": the same full name on both. "login":
 * their Linear email, before the "@", is their GitHub login.
 */
export type MatchBasis = "verified-email" | "public-email" | "commit-email" | "name" | "login";

export interface LinearLink {
  account: LinearPerson;
  how: LinearLinkHow;
  /** The admin's login, when an admin set it. */
  by: string | null;
  /** ISO 8601 */
  at: string;
  /** A match's: how sure it is, and what it rests on. Left out for an admin's, and for a link from before matching. */
  confidence?: MatchConfidence;
  basis?: MatchBasis;
  /** ISO 8601: the person had picked this account themselves, and the matching agreed then. */
  confirmedPick?: string;
}

/**
 * Why a person has no Linear account linked, as an admin is told. "no-match": nothing GitHub says
 * of them matches anyone in Linear. "two-fit": more than one Linear account fits them, or the one
 * that fits fits someone else too. "taken": the one that fits is linked to someone else. "admin":
 * an admin set them to Not linked (`by`). "unread": Linear could not be read just now.
 */
export type UnlinkedWhy = "no-match" | "two-fit" | "taken" | "admin" | "unread";

/**
 * A link Autopilot took off, shown to admins until the person is linked again. "pick": their own
 * pick from before matching, which the matching did not confirm. "match": a match that no longer
 * holds (an email or a name changed, or a second account now fits).
 */
export interface DroppedLink {
  account: LinearPerson;
  was: "pick" | "match";
  /** ISO 8601 */
  at: string;
}

export interface Unlinked {
  why: UnlinkedWhy;
  /** The admin who set Not linked, for "admin". */
  by: string | null;
  dropped: DroppedLink | null;
}

export interface TeamPerson {
  /** GitHub's number for the account: it stays with the account for good, a login may not. */
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  role: Role;
  /** One of the accounts set at install: always an admin, and always let in. */
  setAtInstall: boolean;
  linear: LinearLink | null;
  /** Why they have none, on Settings, Team for admins. Left out when they have one, and elsewhere. */
  unlinked?: Unlinked;
  /** ISO 8601. Null: never signed in to Autopilot. */
  lastSignedInAt: string | null;
}

/**
 * Whether Autopilot can read the organization's members (the App's Members permission). Without
 * it only the accounts set at install sign in, and `url` is where in GitHub it is put right.
 * "not-asked": the App does not ask for it: its owner adds it in the App's permissions.
 * "not-approved": the App asks, and the organization has not accepted it on the installation.
 */
export type MembersAccess =
  | { state: "granted" }
  | { state: "not-asked"; url: string }
  | { state: "not-approved"; url: string };

/**
 * Whether Autopilot may read the verified emails of the people who sign in (the App's Email
 * addresses permission). Without it, matching works on names and public emails only.
 * "not-asked": the App does not ask for it: `url` is its permissions page in GitHub.
 */
export type EmailsAccess = { state: "granted" } | { state: "not-asked"; url: string | null };

/** The Linear team's people, to pick an account from. */
export interface LinearChoices {
  /** The Linear team, as Settings, Connectors has it. */
  team: string;
  /** By name. Null when Linear could not be read just now. */
  people: LinearPerson[] | null;
}

/**
 * One person's numbers in an admin's Settings, Team (Team, step 4). Per-person cost is an admin's
 * only: a member sees their own on Usage.
 */
export interface PersonNumbers {
  /**
   * The plan their runs use this week: their own ("person"), the shared token's ("shared"), or none
   * ("none": no token of their own, and the shared one is not theirs). With how it signs in, and the
   * weekly window of its newest reading.
   */
  plan: "person" | "shared" | "none";
  kind: SignInKind | null;
  week: PlanWindow | null;
  /** This calendar month (UTC), on their own plan: Claude Code's cost when it is paid by the token (null on a plan, whose status says it), and Codex's estimate. */
  month: { claude: MoneyNumber | null; codex: MoneyNumber | null };
  /** Open tickets assigned to them in Linear. Null: no Linear account linked, or Linear could not say. */
  openTickets: number | null;
  /** Runs of their tickets (whose by the one rule, whose.ts), started in the last 7 days. */
  runsWeek: number;
}

/** An amount in US dollars: at least this, when `missing` runs did not say what they cost. */
export interface MoneyNumber {
  costUsd: number | null;
  missing: number;
}

/** GET /api/settings/team: admins only. */
export interface TeamData {
  /** Each person's numbers, by GitHub id (Team, step 4). Left out by a server from before, or when they could not be read. */
  numbers?: Record<string, PersonNumbers>;
  /** The organization, by its GitHub login. */
  org: string;
  /** Its people page on GitHub, where roles are changed. */
  rolesUrl: string;
  members: MembersAccess;
  /** Everyone who may sign in: admins first, then by login. */
  people: TeamPerson[];
  /** ISO 8601: when the organization's members were last read from GitHub. Null: never. */
  readAt: string | null;
  linear: LinearChoices;
  /** Whether people's verified emails can be read. Left out while it is not known, and by a server from before. */
  emails?: EmailsAccess;
  /** ISO 8601 */
  generatedAt: string;
}

/** GET /api/settings/account: the signed-in person's own account. Anyone signed in. */
export interface AccountData {
  me: TeamPerson;
  org: string;
  /** Who a member asks: the admins, by login and name. */
  admins: { login: string; name: string | null }[];
  /** Their own Claude token (Team, step 3). Left out by a server from before it. */
  claude?: OwnClaudeToken;
  /** Whether Autopilot acts as them on GitHub. Left out by a server from before it. */
  github?: PersonGitHub;
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * POST /api/people/:id/linear, admins only. A Linear account's id links it; null sets the person
 * to Not linked; neither is ever replaced by a match. `match: true` takes an admin's choice off,
 * and Autopilot matches the person again.
 */
export type LinkLinearRequest = { linear: string | null } | { match: true };

export interface LinkLinearResult {
  ok: true;
  person: TeamPerson;
}

/** The server's refusals of a link, and the words a screen shows for each. */
export const LINK_LINEAR_REFUSED: Readonly<Record<string, string>> = {
  "admins only": "Only an admin can change a Linear account.",
  "no such person": "This person is no longer in the team. Refresh to see who is.",
  "no such Linear account": "That Linear account is no longer in the Linear team. Refresh and pick again.",
  "Linear account taken": "That Linear account is linked to someone else. Change theirs first.",
  "Autopilot has no bucket to keep the setting in yet": "This cannot be saved yet: Autopilot has no bucket to keep it in.",
};

/**
 * Team, step 2: whose tickets a list holds. "mine": the signed-in person's own (their linked
 * Linear account is the ticket's assignee) and the unassigned ones. "everyone": every ticket,
 * for an admin who asks for it. "person" (step 4): exactly what one other person sees, for an
 * admin who picks them. Every list of tickets and their runs is cut on the server.
 */
export type TicketsView = "mine" | "everyone" | "person";

/**
 * The address's parameter, on the page and on its calls: `?view=everyone`, or `?view=<GitHub id>`
 * for one person (Team, step 4). Me is the address without it. A member's is ignored.
 */
export const VIEW_PARAM = "view";
export const EVERYONE_VIEW = "everyone";

/** The person an address's view names, by GitHub's number for them. Null: Me or Everyone. */
export function personInView(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** What a list's answer says of whose tickets it holds. A server from before step 2 leaves it out. */
export interface ViewWord {
  view: TicketsView;
  /** An admin may pick Me, Everyone or one person; a member has no choice. */
  canSwitch: boolean;
  /** The person has a Linear account linked. Without one, "mine" is the unassigned tickets alone. */
  linked: boolean;
  /** With "person": who, by GitHub's number. Left out otherwise. */
  person?: number;
}

/** GET /api/people, admins only: the team as the person dropdown lists them (Team, step 4). */
export const PEOPLE_PATH = "/api/people";

export interface PickPerson {
  id: number;
  login: string;
  name: string | null;
  role: Role;
}

export interface PeopleList {
  /** Admins first, then by login, as Settings, Team lists them. */
  people: PickPerson[];
}

/** A member who opens, or acts on, another person's ticket or run: the 403's error. */
export const NOT_YOURS = "assigned to someone else";

/**
 * Why an unassigned ticket is another person's (core's whose.ts): they sent it to Autopilot, or
 * nobody did and they created it in Linear.
 */
export type NotYoursBy = "sent" | "created";

/**
 * The body of that 403: the ticket, and whose it is. Assigned: by the name Linear gives its
 * assignee. Unassigned, and another person's by the one rule: by their name in Autopilot, with
 * `by`; a page from before `by` reads it as assigned to them, and still refuses.
 */
export interface NotYoursAnswer {
  error: typeof NOT_YOURS;
  ticket: string;
  assignee: string;
  /** Left out: it is assigned to them. A server from before leaves it out. */
  by?: NotYoursBy;
}

/** The plain page a member is shown in place of another person's ticket. */
export const notYoursWords = (assignee: string, by?: NotYoursBy): string =>
  by === "sent"
    ? `This ticket is ${assignee}'s: they sent it to Autopilot.`
    : by === "created"
      ? `This ticket is ${assignee}'s: they created it in Linear.`
      : `This ticket is assigned to ${assignee}.`;

/** Every form of those words, for a page that tells them from other failures. */
export const NOT_YOURS_FORMS: readonly (NotYoursBy | undefined)[] = [undefined, "sent", "created"];

/**
 * A member who opens, or acts on, another person's own run of no ticket (a draft), or the draft
 * itself (GET /api/drafts/:id, saving it): the 403's error.
 */
export const NOT_YOUR_RUN = "another person's run";

/** The body of that 403: it names nobody, as the run has no ticket. */
export interface NotYourRunAnswer {
  error: typeof NOT_YOUR_RUN;
}

/** The plain page a member is shown in place of another person's run of no ticket. */
export const NOT_YOUR_RUN_WORDS = "This run is someone else's.";

/** The same, on New task, for another person's draft. */
export const NOT_YOUR_DRAFT_WORDS = "This draft is someone else's.";

/**
 * Whose a run is: the ticket's assignee in Linear as the run started, and the person in
 * Autopilot linked to that account (by GitHub's number, and their login then). Null person:
 * nobody in Autopilot is linked to that Linear account.
 */
export interface RunOwner {
  linear: string;
  person: number | null;
  login: string | null;
}
