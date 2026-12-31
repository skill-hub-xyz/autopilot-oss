import type { GitHubAccess, HomeData, TaskClaimsKind, TriggerCandidate } from "@autopilot/core";
import type { GitHubMirror } from "./github-mirror";
import type { InstallSeed } from "./web/settings/install-seed";
import type { RepoChecks } from "./repo-checks";
import type { TaskState, TaskSummary } from "@autopilot/connectors/aws";
import type { GitHubPerson, MergedPull, PullState, RepoAccess } from "@autopilot/connectors/github";
import type { FetchLike } from "@autopilot/connectors/http";
import type { BlockingIssue, LinkedTickets, TicketBlocks, TicketFilesRead, BoardIssue, BoardNote, LabelledTicket, LinearAssignee, LinearComment, LinearIssue, OpenIssue, TicketPeople } from "@autopilot/connectors/linear";
import type { ControlSecrets, EnvConfig } from "./config";
import type { OwnNotes } from "./own-notes";
import type { Recent } from "./recent";
import type { PortRuntime } from "./runtime";
import type { ConfigStore } from "./store";
import type { DevelopmentPort } from "./web/development/port";
import type { AlertsPort } from "./web/alerts/port";
import type { OpsPort } from "./web/ops/port";
import type { ReviewPort } from "./web/review/port";
import type { RunsPort } from "./web/runs/port";
import type { ConnectorsPort } from "./web/settings/connector-port";
import type { SecurityPort } from "./web/security/port";
import type { TeamPort } from "./web/team/port";
import type { SettingsPort } from "./web/settings/port";
import type { TicketsPort } from "./web/tickets/port";

/** A job the function hands to itself so the webhook can be answered at once. */
export interface StartJob {
  kind: "start";
  candidate: TriggerCandidate;
  /** Names the event, from its signed body. The same event always gets the same id. */
  deliveryId: string;
  /** Where the worker calls back. */
  baseUrl: string;
  /** When the webhook arrived, in milliseconds. The run token's expiry counts from here. */
  receivedAt: number;
  /**
   * The ticket was held for tickets that block it, and is let go now (held.ts): by itself, once
   * they merged, or by a person's Start anyway. Its blockers are not looked at again.
   */
  release?: true;
  /**
   * With `release`: the letting go's own claim (held.ts). A start refused because every slot is
   * taken or Autopilot is paused puts the ticket back on hold by it. A job without it (from an
   * older copy of the function) is told it is busy, as before.
   */
  claim?: string;
}

/**
 * A job the function hands to itself to start one part of a plan: the first part once the
 * plan is on the ticket, and each later part once the one before it has its pull request.
 */
export interface NextJob {
  kind: "next";
  issueId: string;
  /** The planning run. Its comment on the ticket holds the plan. */
  planRunId: string;
  /** The run that set the parts going: see partRun in @autopilot/core. */
  chain: string;
  /** Which part to start, counted from 0. */
  part: number;
  /** Where the worker calls back. */
  baseUrl: string;
  /** When the part before it reported, in milliseconds. */
  receivedAt: number;
  /** The part was held for tickets that block its ticket, and is let go now: see StartJob. */
  release?: true;
  /** See StartJob. */
  claim?: string;
}

/** A job the function hands to itself to keep an eye on a task it has just started. */
export interface WatchJob {
  kind: "watch";
  runId: string;
  issueId: string;
  taskArn: string;
  /** Which pass this is, from 1. The chain has a fixed length: see watch.ts. */
  pass: number;
  /** Where the run called back: a run that AWS stops starts again with it (restart.ts). */
  baseUrl?: string;
}

export interface LinearPort {
  getIssue(id: string): Promise<LinearIssue | null>;
  /** Any one ticket of the team. The self-check reads it to prove the key can. */
  sampleIssue(teamKey: string): Promise<LinearIssue | null>;
  /** The text of the comments the key's own account wrote, oldest first: what steers Autopilot. */
  commentBodies(issueId: string): Promise<string[]>;
  /**
   * The ticket's newest 250 comments, whoever wrote them, oldest first. Only for what people
   * asked of a pull request: nothing in them is read for how a run stands.
   */
  comments(issueId: string): Promise<LinearComment[]>;
  /**
   * Writes a note on the ticket. Autopilot's own record keeps it first and posts it to Linear
   * (own-notes.ts): this throws only when the record cannot be written. `short`: what Linear is
   * given in its place if it refuses the note for being too long, Linear's reason at REFUSAL_SLOT.
   */
  createComment(issueId: string, body: string, options?: { short?: string }): Promise<void>;
  /**
   * Posts a note under the id Autopilot made for it, and answers the id Linear keeps it under:
   * that one, or Linear's own when Linear would not take it (LinearClient.postNote). `since`:
   * when the note was kept, so that a post without the id that got there before is found, not
   * made twice. Left out: a stand-in that posts by createComment alone. Only the record
   * (own-notes.ts) calls it.
   */
  postNote?(issueId: string, id: string, body: string, since?: string): Promise<string>;
  /** The comments the key's account wrote on the ticket, with their ids, oldest first: what the record is first made from. Null: no such ticket. */
  ownComments?(issueId: string): Promise<BoardNote[] | null>;
  /** The tickets Linear has as blocking this one, as they stand now. */
  blockedBy(issueId: string): Promise<BlockingIssue[]>;
  /**
   * The tickets linked to this one in Linear: the one it is a part of, those that block it, and
   * those related to it, either way. Null when Linear has no such ticket. Left out: only what blocks it is read (blockedBy).
   */
  linkedTickets?(issueId: string): Promise<LinkedTickets | null>;
  /**
   * The ticket's pictures and files, from its text and its attachments (core's ticket-files.ts).
   * With `expiresInSeconds`, their addresses signed for that long: secrets, handed only to the
   * run's runner. Null when Linear has no such ticket. Left out: a run is given none.
   */
  ticketFiles?(issueId: string, expiresInSeconds?: number): Promise<TicketFilesRead | null>;
  /** The ticket's state, labels and blockers in one request: a held ticket's look. Null when Linear has no such ticket. */
  ticketBlocks(issueId: string): Promise<TicketBlocks | null>;
  viewer(): Promise<{ id: string; name: string }>;
  /** The labelled tickets, each with the newest notes this key's own account wrote on it. */
  board(input: {
    teamKey: string;
    label: string;
    marker: string;
    tickets: number;
    notes: number;
  }): Promise<BoardIssue[]>;
  /** Every note on one ticket, oldest first. */
  notes(issueId: string, marker: string): Promise<BoardNote[]>;
  /**
   * A page of the board's tickets, lightly (which each is and how it stands), and the next page's
   * cursor, null at the end: for Insights, to judge the rows of tickets off the board. Left out: not read.
   */
  labelledTickets?(input: { teamKey: string; label: string; first: number; after: string | null }): Promise<{ tickets: LabelledTicket[]; next: string | null }>;
  /** A page of the team's tickets with Autopilot's notes, changed since `since`, for Insights' fill of the past. Left out: none can be listed. */
  pastTickets?(input: { teamKey: string; marker: string; since: string; first: number; notes: number; after: string | null }): Promise<{ issues: BoardIssue[]; next: string | null }>;
  /** The team's open tickets, at most `first`, and whether there are more. */
  openIssues(input: { teamKey: string; first: number }): Promise<OpenTickets>;
  /** Puts the team's label of that name on a ticket. False when there is no such label. */
  addLabel(issueId: string, teamKey: string, name: string): Promise<boolean>;
  /**
   * Whose each of these tickets is: its assignee by key, null when nobody is. A key Linear does
   * not have is left out. Left out of the port: each ticket is read on its own (web/team/mine.ts).
   */
  assignees?(teamKey: string, keys: readonly string[]): Promise<Map<string, LinearAssignee | null>>;
  /** The same tickets' assignees and who created each, for Insights' fill of whose each ticket is. Left out: the fill asks `assignees`. */
  ticketPeople?(teamKey: string, keys: readonly string[]): Promise<Map<string, TicketPeople>>;
  /** Assigns a ticket to one person, by Linear's id for them. Left out: tickets cannot be assigned here. */
  assign?(issueId: string, assigneeId: string): Promise<void>;
}

export interface GitHubAppPort {
  describe(): Promise<{ id: number; slug: string; clientId: string }>;
  repoInstallationId(owner: string, repo: string): Promise<number | null>;
  /** A token for the repositories named and no other. */
  createRepoToken(
    installationId: number,
    repo: string | readonly string[],
    access: RepoAccess,
  ): Promise<GitHubAccess>;
}

/** The team's open tickets, as Linear lists them, and whether it has more. */
export interface OpenTickets {
  issues: OpenIssue[];
  more: boolean;
  /** When Linear listed them, in ms. Left out: just now. */
  at?: number;
}

export interface RepoPort {
  info(): Promise<{ defaultBranch: string; cloneUrl: string }>;
  branchExists(branch: string): Promise<boolean>;
  /** How a pull request stands. Null when the repository has none with that number. */
  pull(number: number): Promise<PullState | null>;
  /** Every pull request whose changes are on this repository's own branch, open or not, newest first. */
  pullsOnBranch(branch: string): Promise<PullState[]>;
  /**
   * Opens a pull request with the token the client was made with: the App's, for a run's pull
   * request that cannot be opened in its person's name (run-pull.ts). Throws HttpError when GitHub refuses.
   */
  openPull(input: { title: string; head: string; base: string; body: string }): Promise<{ url: string; number: number }>;
  /** What a pull request changes, as a diff. Null when the repository has none with that number. */
  pullDiff(number: number): Promise<string | null>;
  /** What the commit `head`, by its id, changes against the branch `base` (three dots), as a diff. Null when GitHub has no such branch or commit. */
  commitDiff(base: string, head: string): Promise<string | null>;
  /** How many pull requests are open. `more`: there are more than were counted. */
  /** How many are open; with how many are drafts and when the oldest was opened, when the reader says. */
  openPulls(): Promise<{ count: number; more: boolean; drafts?: number; oldestAt?: string | null }>;
  /** The pull requests merged since a time in ms, newest first. `more`: not all were read. */
  mergedPulls(since: number): Promise<{ pulls: MergedPull[]; more: boolean }>;
  /** Every file path on a branch. */
  tree(ref: string): Promise<{ paths: string[]; truncated: boolean }>;
  /** A file's text on a branch, or null when there is no such file. */
  fileText(path: string, ref: string): Promise<string | null>;
}

/**
 * What the function remembers between calls while Lambda keeps this copy warm. It only
 * saves calls to Linear and GitHub: nothing is wrong when it is empty.
 */
/** Home's four numbers a week ago (core's HomeScreen.weekAgo). */
export interface WeekAgo {
  openTickets: number | null;
  ready: number | null;
  openPulls: number | null;
  shippedWeek: number | null;
}

export interface WebMemory {
  /** The GitHub App's public client id. It does not change. */
  clientId?: string;
  home?: { at: number; data: HomeData };
  /** GitHub's last answer about open and merged pull requests. */
  github?: GitHubMirror;
  /** After GitHub failed: when it may be asked again, in ms. */
  githubRetry?: number;
  /** The team's last list of open tickets, kept for when Linear cannot list them. */
  open?: OpenTickets;
  /** After that list failed: when it may be asked for again, in ms. */
  openRetry?: number;
  /** The repositories' last checks. */
  repoChecks?: RepoChecks;
  /** Whether ECS last answered, and when. */
  aws?: { at: number; ok: boolean };
  /**
   * This function's own address, from the last request that came through it: where a run that
   * Home finds stopped calls back once it is started again (watch.ts, settleStopped).
   */
  callbackBase?: string;
  /** When this copy last looked at each held ticket in Linear, in ms, by ticket id (held.ts). */
  heldLooked?: Map<string, number>;
  /** The stopped worker tasks the tick is done with, by task id (tick.ts). */
  settled?: Set<string>;
  /** When this copy last read each stopped run's ticket off Home's board, in ms, by ticket key (tick.ts). */
  stoppedRead?: Map<string, number>;
  /** The runs going now, by run id, and the open pull request each adds to, as their start notes say (pull-over.ts). */
  pullWatch?: Map<string, import("./pull-over").PullWatch>;
  /** How many times this copy has written a fix of merge conflicts or the list of fixes: a call that did moves the stamp. */
  fixWrites?: number;
  /** How many times this copy has written something Security's pages show: a call or a tick that did moves the stamp. */
  securityWrites?: number;
  /** The change stamp this copy last saw in the bucket, or put there (stamp.ts). Null: the bucket had none. */
  stamp?: string | null;
  /**
   * When this copy last learned that something changed what the screens show, by its own clock
   * in ms: what it kept before that is old, however young (sinceChange in stamp.ts).
   */
  changedAt?: number;
  /** When this copy last looked for newer versions of the imported skills, by its own clock in ms (skill-newer.ts). */
  skillNewerAt?: number;
  /** When this copy last read the team key a person set in Settings, by its own clock in ms (connector-config.ts). */
  team?: number;
  /** Whether this copy has read the team setting once: until then it does no team-scoped work. */
  teamRead?: boolean;
  /** When this copy last read the repositories set in Settings, by its own clock in ms (web/settings/repositories.ts). */
  repos?: number;
  /** Whether this copy has read the repositories once: until then it does no repository-scoped work. */
  reposRead?: boolean;
  /** When this copy last read the models kept in Settings, Models, by its own clock in ms (web/settings/models.ts). */
  models?: number;
  /** The install seed as this copy last read it, its absence too, and when (web/settings/install-seed.ts). */
  seed?: { at: number; seed: InstallSeed | null };
  /** When this copy last failed to read the install seed, by its own clock in ms. */
  seedFailedAt?: number;
  /** When the bucket last failed to answer a call's read in time, by this copy's clock: no call waits on it again for 15 s. */
  bucketLateAt?: number;
  /**
   * The Linear webhook signing secret's day of two, as this copy last read it (connector-config.ts):
   * when it read it, the day (null: none open), and the previous secret once read.
   */
  webhookWindow?: { at: number; since: string | null; until: number; previous: string | null; proven: boolean; previousSecret?: string | null };
  /** When this copy last read the control secret afresh for a webhook that did not match, in ms. */
  webhookFreshAt?: number;
  /** The UTC day this copy kept Home's numbers for in Insights' daily lines, and how many of the four it knew (insights-days.ts). */
  homeDay?: { day: string; known: number };
  /**
   * The tick's last try to keep them, when no Home build had (insights-days.ts): its UTC day, when
   * it began by this copy's clock in ms, and whether its build is still going.
   */
  homeDayTried?: { day: string; at: number; going: boolean };
  /** Home's four numbers a week before the UTC day `day`, read once a day from Insights' daily lines. Null: not kept yet. */
  homeWeekAgo?: { day: string; value: WeekAgo | null };
  /** When this copy last put Home's board into Insights' rows (dropped tickets), epoch ms. */
  rowsBoardAt?: number;
  /** When this copy last looked for runs whose record is ahead of their row, epoch ms (insights-mend.ts). */
  rowsMendAt?: number;
  /** When this copy last read each such run's record, by run id, epoch ms (insights-mend.ts). */
  rowsMendLooked?: Map<string, number>;
  /** When this copy last read the whole list of labelled tickets for Insights' rows, epoch ms (insights-mend.ts). */
  labelledAt?: number;
  /** The organization's members as this copy last read them from the bucket, by its own clock in ms (web/team/members.ts). */
  members?: { at: number; doc: import("./web/team/members").KeptMembers | null };
  /** When this copy last asked GitHub who is in the organization, by its own clock in ms. */
  membersReadAt?: number;
  /** Each person's links as this copy last read them from the bucket, by its own clock in ms (web/team/mine.ts). */
  people?: { at: number; doc: import("./web/team/people").PeopleDoc };
  /** Whose each ticket is, as Linear last said, by ticket key, by this copy's clock in ms (web/team/mine.ts). */
  assignees?: Map<string, { at: number; assignee: LinearAssignee | null }>;
  /**
   * Whose each unassigned ticket is, by key, from Insights' rows, by this copy's clock in ms; with
   * `linksAt`, when the people's links a creator was found by were read (web/team/mine.ts).
   */
  senders?: { at: number; byKey: Map<string, import("./web/team/mine").SentBy>; linksAt?: number };
  /** Who put the label on each ticket with a Send, by key, as its pick says, null for nobody, by this copy's clock in ms (web/team/mine.ts). */
  sentPicks?: Map<string, { at: number; by: string | null }>;
  /** Whose each run is, by run id, by this copy's clock in ms; `lasting` ones for good (web/team/run-door.ts). */
  runPlaces?: Map<string, { at: number; place: import("./web/team/run-door").RunPlace; lasting: boolean }>;
  /** The run each agent worker's task was started for, by task id (web/team/run-door.ts). */
  taskRuns?: Map<string, string>;
  /** Who asked for the draft kept under each run id, null for none, by this copy's clock in ms (web/team/run-door.ts). */
  draftAskers?: Map<string, { at: number; asker: import("./web/team/run-door").DraftAsker | null }>;
  /** The Linear team's people as this copy last read them, by its own clock in ms (web/team/people.ts). */
  linearPeople?: { at: number; team: string; people: import("@autopilot/connectors/linear").LinearTeamPerson[] };
  /** Whether the install's role may keep personal Claude tokens, as AWS last said (team/claude-token.ts). */
  ownTokensAllowed?: { at: number; allowed: boolean };
  /** When this copy last tidied the people's GitHub permissions, by its own clock in ms (team/github-token.ts). */
  githubTidyAt?: number;
  /** Pull requests known to be merged, by repository and number. That never changes back. */
  merged: Map<string, PullState>;
  /** A read-only token for one repository, until shortly before it expires. */
  tokens: Map<string, { token: string; until: number }>;
}

export const emptyWebMemory = (): WebMemory => ({ merged: new Map(), tokens: new Map() });

export interface LauncherPort {
  countRunning(): Promise<number>;
  findForIssue(issueKey: string): Promise<string[]>;
  /** A run on a ticket names the ticket. A task that belongs to no ticket names its kind. */
  launch(
    input: ({ issueKey: string } | { task: TaskClaimsKind }) & {
      clientToken: string;
      environment: Record<string, string>;
    },
  ): Promise<string>;
  describe(taskArn: string): Promise<TaskState | null>;
  /** The worker tasks ECS still remembers: running, and stopped within about an hour. */
  recentTasks(): Promise<TaskSummary[]>;
}

/** Autopilot's bucket, as the UI's areas use it. ObjectStore in @autopilot/connectors is one. */
export interface ObjectStorePort {
  /** The JSON at a key, or null when there is nothing there. */
  getJson(key: string): Promise<unknown>;
  putJson(key: string, value: unknown): Promise<void>;
  /**
   * An address to upload one object to, for `seconds`, with no credentials of one's own. With
   * `exact`, only an upload of that many bytes, of that content type, is taken.
   */
  uploadUrl(key: string, contentType: string, seconds: number, exact?: { bytes: number }): Promise<string>;
  /**
   * An address to download one object from, for `seconds`, answered with `contentType` when given.
   * `reader: "service"` for an address a worker or the function itself reads (the docker runtime
   * gives those its address on the install's network); left out, a person's browser.
   */
  downloadUrl(key: string, seconds: number, options?: { contentType?: string; reader?: "browser" | "service" }): Promise<string>;
  /**
   * How many bytes the object at a key holds, without reading it. Null when there is nothing there.
   * A stand-in without it is taken at its word: what a record names is there.
   */
  sizeOf?(key: string): Promise<number | null>;
}

/** What an area's port is made from. */
export interface PortBase {
  env: EnvConfig;
  secrets: Deps["secrets"];
  now(): number;
  /** Null until the bucket exists. */
  objects: ObjectStorePort | null;
  /** What a runtime other than AWS gives in place of AWS's clients (runtime.ts). Left out: AWS. */
  runtime?: PortRuntime;
}

/**
 * The UI's areas, one port each. An area owns its port's interface and its factory, in
 * `web/<area>/port.ts`, and changes them without touching this file.
 */
export interface UiPorts {
  /** Null until the bucket exists. */
  objects: ObjectStorePort | null;
  /** Settings a person changes in the web app. Null until the bucket exists. */
  store: ConfigStore | null;
  development: DevelopmentPort;
  runs: RunsPort;
  review: ReviewPort;
  tickets: TicketsPort;
  settings: SettingsPort;
  /** Settings, Connectors: the secrets a person changes there. */
  connectors: ConnectorsPort;
  ops: OpsPort;
  alerts: AlertsPort;
  security: SecurityPort;
  /** Settings, Team: who is in the organization, and each person's Linear account. */
  team: TeamPort;
}

/** Everything the handler needs from outside. Tests pass fakes. */
export interface Deps {
  env: EnvConfig;
  /** The control secret. `fresh` reads it now instead of using what was read lately. */
  secrets(options?: { fresh?: boolean }): Promise<ControlSecrets>;
  linear(): Promise<LinearPort>;
  githubApp(): Promise<GitHubAppPort>;
  repo(token: string, owner: string, name: string): RepoPort;
  botIdentity(slug: string, token: string): Promise<{ name: string; email: string }>;
  launcher: LauncherPort;
  enqueue(job: StartJob | WatchJob | NextJob): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** The last few decisions, kept in memory for the self-check. */
  recent: Recent;
  /** Autopilot's own record of its notes (own-notes.ts), behind `linear`. Left out: there is no storage, and Linear's notes are read. */
  ownNotes?: OwnNotes;
  /**
   * Who is signing in to the web app: trades GitHub's code for the person's identity.
   * Null when GitHub does not accept the code.
   */
  identifyPerson(input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<GitHubPerson | null>;
  webMemory: WebMemory;
  /** Overrides the callback address. Normally unset. */
  publicBaseUrl?: string;
  ui: UiPorts;
  /** Add a skill's reads of api.github.com (skill-source.ts). Unset: the platform's fetch. Tests set a stand-in. */
  fetchGitHub?: FetchLike;
  /** The reads of OpenAI's billing with the admin key (openai-billing.ts). Unset: the platform's fetch. Tests set a stand-in. */
  fetchOpenAI?: FetchLike;
  /** GitHub as a person: their permission renewed, and what they do (team/github-token.ts). Unset: the platform's fetch. Tests set a stand-in. */
  fetchGitHubAsPerson?: FetchLike;
}
