/**
 * What the control function tells the web app. The web app imports these types from
 * `@autopilot/core/web`, so the two cannot drift apart. Types only: nothing here may import
 * anything but types, because the web app is built for a browser.
 */
import type { Ask } from "./ask";

/** Which repository a ticket belongs to, by the short name Settings gives it, such as "api". */
export type RepoKey = string;

/** The design doc's status vocabulary, as far as the control function can tell today. */
export type Status =
  | "queued"
  | "agent_working"
  | "needs_you"
  | "failed"
  | "blocked"
  | "merged"
  /** Linear has the ticket as done, and none of its pull requests was merged: closed by hand. */
  | "done"
  | "cancelled";

/**
 * Two roles, both from GitHub (docs/design/README.md, Settings, Team): the owners of the
 * organization Autopilot's App is installed on are admins, every other member is a member. The
 * accounts set at install are always admins. Nobody changes a role in Autopilot.
 */
export type Role = "admin" | "member";

export interface Session {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  role: Role;
}

/**
 * Why a sign-in, or a call, was refused: the 403's body. "not-member": the account is not in the
 * organization (or left it). "install-only": Autopilot cannot see the organization's members yet,
 * so only the accounts set at install come in. "unread": it could see them, but GitHub has not
 * answered for over an hour, so only those accounts come in until it does. A server from before
 * the team says none.
 */
export interface NoAccessAnswer {
  error: "no access";
  login: string;
  /** The organization, by its GitHub login. */
  org?: string;
  why?: NoAccessWhy;
}

export type NoAccessWhy = "not-member" | "install-only" | "unread";

/** What a member gets on a route only an admin may call: never read as "no access". */
export interface AdminsOnlyAnswer {
  error: "admins only";
}

export interface PullRef {
  /** owner/name */
  repo: string;
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
}

/**
 * The last fix of merge conflicts in one of a ticket's pull requests, while it is the ticket's
 * word. "fixing": Claude is fixing them. "merging": they are fixed, and Autopilot merges once the
 * fix's checks pass. Both are an agent's work, and the ticket is working. "fixed" (nobody asked
 * for the merge), "failed" (nothing was pushed) and "stopped" (the merge after it did not
 * happen) wait on a person, and the line says why.
 */
export interface ConflictWord {
  state: "fixing" | "merging" | "fixed" | "failed" | "stopped";
  /** owner/name */
  repo: string;
  number: number;
  /** In plain words: "Fixing merge conflicts in #123". */
  line: string;
  /** ISO 8601: when the fix started, or when it ended. */
  at: string;
}

/**
 * A ticket Autopilot holds: it waits for other tickets whose change is not in yet, blocked in
 * Linear or set in Autopilot to start after them, so no run starts on it (docs/how-it-works.md,
 * Blocked tickets, and tickets that start after others). It starts by itself once they are, or
 * when a person starts it anyway.
 */
export interface HeldWord {
  /** What it waits for, each ticket that blocks it. */
  blockers: HeldBlocker[];
  /**
   * The tickets that wait for one another with this one, itself among them, in order: none of
   * them can start by itself, so a person starts one. Null when there is no such circle.
   */
  circle: string[] | null;
  /**
   * Nothing blocks it any more, and it waits its turn: Autopilot is paused, or every agent slot
   * is in use, or ("token") its person has no Claude token of their own and the shared one is not
   * theirs (Team, step 3). Null while a blocker holds it.
   */
  turn: "paused" | "busy" | "token" | null;
  /** With turn "token": whose Claude token it waits for. */
  token?: { login: string | null };
  /** ISO 8601: since when it is held. */
  since: string;
  /** Blocks in Linear it does not wait for, as a person said in Autopilot. Left out when there are none. */
  setAside?: SetAsideWait[];
  /**
   * It was sent with others to "Let Autopilot decide", and waits for their order: "working" while
   * Autopilot works it out, "failed" when it could not (nothing starts it by itself then). Left out
   * once the order is known, and for a ticket sent any other way.
   */
  ordering?: "working" | "failed";
}

/** One ticket that blocks a held one, and what it waits for of it. */
export interface HeldBlocker {
  key: string;
  title: string;
  url: string;
  /** "merge": its pull requests are to merge. "done": Linear is to have it as done (Autopilot has no pull request of it). */
  waits: "merge" | "done";
  /** Where the wait was set: a block in Linear, or in Autopilot by a person. Left out by a server from before (Linear's). */
  from?: WaitFrom;
}

/**
 * Where a wait was set, so a person knows where it is changed: a block in Linear (Autopilot only
 * reads it, and may be told not to wait for it); in Autopilot by a person, by whom and when (ISO
 * 8601); or by Autopilot itself, when it worked out the order of tickets sent together, when, and
 * why in a few words. Autopilot's is changed as a person's is.
 */
export type WaitFrom = { where: "linear" } | { where: "autopilot"; by: string; at: string } | { where: "ordered"; why: string; at: string };

/** A block in Linear that a person told Autopilot not to wait for: by whom and when (ISO 8601). Linear still shows it. */
export interface SetAsideWait {
  key: string;
  title: string;
  url: string;
  by: string;
  at: string;
}

/** One repository's share of a ticket: the repository, and its pull request once it has one. */
export interface TicketPart {
  repo: RepoKey;
  /** Null while the part has no pull request, and when GitHub no longer has it. */
  pull: PullRef | null;
}

/** What every decision that waits for a person carries. */
interface GateBase {
  id: string;
  ticketKey: string;
  ticketTitle: string;
  ticketUrl: string;
  /** The repository the decision is about. */
  repo: RepoKey | null;
  /** The ticket's parts, as on its row. A server from before plans leaves them out. */
  parts?: TicketPart[];
  /** One line under the title: "1 pull request", "3 questions", or the reason. */
  detail: string;
  /** The card's one primary action. So far it is a link that opens in a new tab. */
  action: { label: string; href: string };
  /** ISO 8601 */
  waitingSince: string;
}

/** A decision the ticket's notes and pull requests show: a merge, Claude's questions, a stop. */
export interface TicketGate extends GateBase {
  kind: "ready_to_merge" | "questions" | "blocked";
}

/** A live session that waits on the person's answer or approval: its run, and what it asks. */
export interface SessionGate extends GateBase {
  kind: "session";
  runId: string;
  ask: Ask;
}

/** One decision that waits for a person. Only a session's carries a run and what it asks. */
export type Gate = TicketGate | SessionGate;

export interface TicketRow {
  key: string;
  title: string;
  url: string;
  /** The repository the ticket's status is about. */
  repo: RepoKey | null;
  status: Status;
  /** ISO 8601 */
  updatedAt: string;
  actor: "agent" | "person";
  /** The pull request the ticket's status is about. */
  pull: PullRef | null;
  /**
   * Every repository the ticket is done in, in the order the pull requests are to be
   * merged: one for a ticket whose title names its repository, one for each part of a
   * plan, none while the repository is not known. A server from before plans leaves it out.
   */
  parts?: TicketPart[];
  /** A fix of merge conflicts in one of its pull requests, while that is its word. Left out when there is none. */
  conflicts?: ConflictWord;
  /** Held: Linear has it as blocked by tickets not merged yet, and no run starts. Left out when it is not. */
  held?: HeldWord;
}

/**
 * Whether Autopilot could take a ticket now, judged by rules on what the ticket says and
 * where it stands in Linear. No model is asked.
 */
export type Readiness = "ready" | "needs_input" | "not_suitable";

/** An open ticket that does not carry the label yet, and what Autopilot makes of it. */
export interface BacklogRow {
  key: string;
  title: string;
  url: string;
  /** The repository its title names. Null when it names none: a plan would pick them. */
  repo: RepoKey | null;
  /** Linear's priority: 1 is urgent, 4 is low, 0 is none. */
  priority: number;
  /** Who it is assigned to, by their Linear username. Null when nobody is. A server from before it leaves it out. */
  assignee?: string | null;
  /** ISO 8601 */
  updatedAt: string;
  readiness: Readiness;
  /** Why, in a few words. */
  reason: string;
}

/** The three numbers at the top of Home, and the merges of the last 30 days. */
export interface Summary {
  /** The team's open tickets: not done, not cancelled, not a duplicate. */
  openTickets: number;
  /** There are more open tickets than were counted. `ready` is then of those counted. */
  more: boolean;
  /** Open tickets without the label that are ready. */
  ready: number;
  /** Open pull requests across the repositories. Null when GitHub has not answered. */
  openPulls: number | null;
  /** Pull requests merged in the last 30 days. Null when GitHub has not answered. */
  merged30: number | null;
  /** More pull requests are open than were counted. */
  pullsMore?: boolean;
  /** More were merged than were counted. */
  mergedMore?: boolean;
}

/** One thing checked in a repository, by a rule on its files. */
export interface RepoCheck {
  key: "pr_checks" | "tests" | "deploy" | "agent_notes";
  /** Null: not known, because the repository could not be read whole. */
  ok: boolean | null;
  /** What was found: "test.yml runs on pull requests", "No test files found". */
  detail: string;
}

/** How ready a repository is for pull requests written by an agent. */
export interface RepoReadiness {
  repo: RepoKey;
  /** owner/name */
  name: string;
  /** Null when the repository could not be read. */
  checks: RepoCheck[] | null;
  /** ISO 8601. Null when it has not been read yet. */
  checkedAt: string | null;
}

/** A connection Autopilot uses. The web app names each and says what it unlocks. */
export type SetupKey = "linear" | "github" | "claude" | "codex" | "figma" | "aws";

export interface SetupItem {
  key: SetupKey;
  /**
   * Its name when the install's differs from the usual one: the runner of an install without AWS
   * ("Docker", "Kubernetes") in the aws item's place. Left out: the web app's own name for it.
   */
  name?: string;
  /**
   * "connected": seen working. "missing": not set up. "unchecked": not seen either way, for
   * example a key that only a run uses, before the first run.
   */
  state: "connected" | "missing" | "unchecked";
  /** How it stands, in a few words. */
  detail: string;
  /** When a run last showed it working. ISO 8601. */
  at?: string;
}

export interface ActivityEvent {
  id: string;
  /** ISO 8601 */
  at: string;
  actor: "agent" | "person";
  who: string | null;
  text: string;
  url: string | null;
  /**
   * The ticket the event is about, when it is one of Autopilot's: the event opens its page in
   * Autopilot, not `url`. Left out for other events, and by an older API.
   */
  ticketKey?: string;
}

export interface HomeData {
  running: boolean;
  /** Oldest first. */
  gates: Gate[];
  pipeline: { status: Status; count: number }[];
  tickets: TicketRow[];
  /** Newest first, at most 10. */
  activity: ActivityEvent[];
  /** ISO 8601 */
  generatedAt: string;
  /**
   * The team's open tickets that do not carry the label, most recently changed first. A
   * server from before this leaves it out, and so do the next three.
   */
  backlog?: BacklogRow[];
  summary?: Summary;
  /** The ticket Home offers to send first: the best of the ready ones. */
  suggested?: string | null;
  /** When GitHub's pull requests were read. Null when GitHub has not answered. */
  githubAt?: string | null;
  /**
   * When the open tickets were read. Older than `generatedAt` when Linear could not list them
   * and the last list is shown.
   */
  backlogAt?: string;
  /** Each repository's checks. */
  repos?: RepoReadiness[];
  setup?: SetupItem[];
  /**
   * The findings Security says wait on a decision: Home's card leads to Security. Left out when
   * there are none, when Security's counts cannot be read or are from before they were counted,
   * and by a server from before it.
   */
  security?: HomeSecurity;
  /**
   * Home's "Needs your review": the pull requests a review is asked of the person on (by name, or
   * as a member of an asked team), and that they have not reviewed at the commit there now.
   * Left out when there are none, and by a server from before it.
   */
  reviews?: ReviewAsk[];
}

/**
 * How many things wait on the person: each of Home's cards, the Security card as one however
 * many findings it holds, and each review asked of them. Home's "Needs you" and the top bar's
 * count both say this number.
 */
export const needsYouCount = (home: Pick<HomeData, "gates" | "security" | "reviews">): number =>
  home.gates.length + (home.security ? 1 : 0) + (home.reviews?.length ?? 0);

/**
 * What Home's Security card counts: the findings that wait on a person's decision (critical, or
 * high and known to be exploited, with no ticket and not set aside), each once.
 */
export interface HomeSecurity {
  count: number;
  /** The part of `count` known to be exploited. */
  exploited: number;
  /** The repositories they are in. */
  repos: number;
}

/** The order the pipeline strip shows the states in. */
export const STATUS_ORDER: readonly Status[] = [
  "queued",
  "agent_working",
  "needs_you",
  "failed",
  "blocked",
  "merged",
  "done",
  "cancelled",
];

/** One ticket on Home's "Needs your review": a review asked of the person, not given on the commit there now. */
export interface ReviewAsk {
  /** `review:<owner/name>#<number>`: one per pull request. */
  id: string;
  ticketKey: string;
  ticketTitle: string;
  /** owner/name */
  repo: string;
  number: number;
  url: string;
  /** Who opened it, or whose ticket it is, by login. Null when not known. */
  from: string | null;
  /** Asked of them as a member of a team: the team's name. Null when asked by name. */
  team: string | null;
  /** They reviewed an earlier commit, and the pull request moved on since. */
  again: boolean;
  /** ISO 8601: when the pull request last changed. */
  since: string;
}
