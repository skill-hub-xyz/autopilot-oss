import {
  repositories,
  STATUS_ORDER,
  TRIGGER_LABEL,
  byUrgency,
  judge,
  mapTitleToRepo,
  type ActivityEvent,
  type BacklogRow,
  type CardFacts,
  type Gate,
  type SessionGate,
  type TicketGate,
  type HomeData,
  type HomeScreen,
  type InFlightRun,
  type PullRef,
  type RepoKey,
  type RepoReadiness,
  type ReviewVerdict,
  type Status,
  type TicketPart,
  type TicketRow,
  repoWord,
} from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue, OpenIssue } from "@autopilot/connectors/linear";
import { readGitHub, ticketOf, type GitHubMirror } from "./github-mirror";
import { foundPulls, openLists } from "./ground-truth";
import { NOTE_MARKER, SAVED_LINE, afterStartOver, readNotes, saysKept, type Note, type NoteKind } from "./messages";
import { homeWeekAgo, keepHomeDay } from "./insights-days";
import { keepBoardDrops } from "./insights-rows";
import { safeReason } from "./errors";
import type { Deps, LinearPort, OpenTickets } from "./ports";
import { checkRepos } from "./repo-checks";
import { keptRepoToken } from "./repo-tokens";
import { goneWithoutWord, liveRuns } from "./live";
import { awsAnswers, runnerOf, setupOf, type RunnerName } from "./setup";
import { sinceChange } from "./stamp";
import { settleStopped } from "./watch";
import { parkedGates, sessionGates } from "./web/runs/sessions";
import { CopyUnreadable } from "./own-notes";
import { homeSecurity } from "./web/security/notify";
import { figmaConnected } from "./web/settings/tools";
import { keepIssueAssignees } from "./web/team/mine";

/**
 * The web app's Home screen, worked out from what is already written down elsewhere: the
 * labelled tickets in Linear, Autopilot's own record of its notes on them in its storage
 * (own-notes.ts: Linear's copy of the notes is a timeline, never read back), and the state of
 * each pull request on GitHub.
 */

/** How many tickets Home looks at: the most recently changed ones that carry the label. */
export const HOME_TICKETS = 40;
/**
 * How many of a ticket's newest notes come along with the board. A ticket that was planned
 * gets two notes for its plan and two for each part, and as many again when a part is tried
 * a second time. Thirty holds that with room to spare, and a ticket that fills them is asked
 * for all of its notes: see loadHome.
 */
export const NOTES_PER_TICKET = 30;
const ACTIVITY_EVENTS = 10;

/** How long an answer is reused. Short enough that a new label shows almost at once. */
export const HOME_TTL_MS = 10_000;

/** How many of the team's open tickets Home judges: the most recently changed ones. */
export const OPEN_TICKETS = 100;

/** After Linear could not list the open tickets, it is not asked again for this long. */
export const OPEN_RETRY_MS = 60_000;

/** A labelled ticket gets its "started" note within seconds. After this long, it was missed. */
export const PICKUP_GRACE_MS = 5 * 60_000;


/** A pull request named in one of Autopilot's notes, in one of the repositories it works on. */
export interface PullAsk {
  owner: string;
  name: string;
  number: number;
  url: string;
}

export const pullKey = (ask: Pick<PullAsk, "owner" | "name" | "number">) =>
  `${ask.owner}/${ask.name}#${ask.number}`.toLowerCase();

/** Null unless the link is a pull request of a repository Autopilot works on. */
export function readPullLink(url: string | undefined): PullAsk | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})$/.exec(url);
  if (!match) return null;
  const target = repositories().find(
    (t) =>
      t.owner.toLowerCase() === match[1]!.toLowerCase() &&
      t.name.toLowerCase() === match[2]!.toLowerCase(),
  );
  if (!target) return null;
  const number = Number(match[3]);
  return {
    owner: target.owner,
    name: target.name,
    number,
    url: `https://github.com/${target.owner}/${target.name}/pull/${number}`,
  };
}

export interface Seen {
  id: string;
  at: string;
  note: Note;
  /** The note as written: what the worker reported is quoted between its first and last lines. */
  body: string;
}

/**
 * Linear writes a time with milliseconds and GitHub without. As text the two do not sort
 * together, so times are compared as times.
 */
const time = (iso: string) => Date.parse(iso) || 0;
/**
 * Newest first, and tickets changed at the same moment by key: the order Linear lists them in may
 * differ from one read to the next, and a list must not jump between refreshes of the same data.
 */
const newestTicketFirst = (a: { key: string; updatedAt: string }, b: { key: string; updatedAt: string }) =>
  time(b.updatedAt) - time(a.updatedAt) || a.key.localeCompare(b.key, "en", { numeric: true });

/** A ticket's notes from Autopilot, oldest first, each read back with what it says. */
export function notesOf(issue: BoardIssue): Seen[] {
  const raws = [...issue.notes].sort((a, b) => time(a.createdAt) - time(b.createdAt));
  const notes = readNotes(raws.map((raw) => raw.body));
  const seen: Seen[] = [];
  raws.forEach((raw, index) => {
    const note = notes[index];
    if (note) seen.push({ id: raw.id, at: raw.createdAt, note, body: raw.body });
  });
  return seen;
}

/**
 * The note that says where the ticket stands: the last one, leaving out the two that are
 * about a second request and not about the run. "Already working" is one. The other says
 * the plan's pull requests are still waiting, and they are what the ticket shows.
 */
export function standing(seen: readonly Seen[]): Seen | undefined {
  for (let i = seen.length - 1; i >= 0; i--) {
    const { kind } = seen[i]!.note;
    if (kind !== "already_running" && kind !== "plan_waiting") return seen[i];
  }
  return undefined;
}

/** The notes of a run that ended without a pull request: each quotes the worker's own account. */
const ACCOUNTED: readonly NoteKind[] = ["no_changes", "no_plan", "blocked", "timed_out", "failed", "stopped", "interrupted"];

/**
 * What a run said when it ended without a pull request: the worker's account, which its note
 * quotes. Empty for a note of another kind, and for one that quotes nothing. The zero-width
 * spaces the note puts in so that Linear links and mentions nothing are taken out again.
 */
export function accountIn(seen: Seen): string {
  if (!ACCOUNTED.includes(seen.note.kind)) return "";
  return seen.body
    .replace(/\u200b/g, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.startsWith(">"))
    .map((line) => line.replace(/^>\s?/, "").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * How the worker's account begins when Claude stopped to ask: as it finished with its questions,
 * or when nobody answered in the time a session waits and Claude Code did not finish as told
 * (the worker's runner writes both).
 */
const ASKS = /^(?:Claude Code needs answers before it can |Nobody answered Claude Code in the time Autopilot waits for a person)/;

/**
 * The questions Claude asked, from the note of a run that stopped to ask: the list that ends
 * the worker's quoted account. None when the run stopped for another reason.
 */
export function questionsIn(body: string): string[] {
  const quoted = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.startsWith(">"))
    .map((line) => line.replace(/^>\s?/, "").trim());
  if (!quoted.some((line) => ASKS.test(line))) return [];
  const asked: string[] = [];
  for (let i = quoted.length - 1; i >= 0; i--) {
    const item = /^- (.+)$/.exec(quoted[i]!);
    if (!item) {
      if (quoted[i] === "" && asked.length === 0) continue;
      break;
    }
    asked.unshift(item[1]!.trim());
  }
  return asked.slice(0, 20);
}

/**
 * Where a ticket stands, as far as Autopilot's own notes on it say.
 *
 * A ticket whose title names its repository has one run and one pull request. A ticket that
 * was planned has a plan of one to three parts, each with a run and a pull request of its
 * own. A later request replaces what was there before: a new plan, or a run that the title
 * pins to one repository.
 */
interface Reading {
  /** The notes where the ticket stands is read from: those since its newest start over, if any. */
  seen: Seen[];
  /** Every note, a start over's earlier ones too: what happened, for the activity. */
  all: Seen[];
  /** The note that says where the ticket stands. */
  last?: Seen;
  /** The repositories of the plan the ticket is on, in the plan's order. */
  plan?: RepoKey[];
  /** Which part of the plan the standing note is about, counted from 1. */
  part?: number;
  /**
   * Autopilot's own pull requests, as its notes name them, in the order they are to be merged:
   * what GitHub is asked about, and what a merge or a request for changes is about.
   */
  asks: PullAsk[];
  /** With a plan: the pull request of each of its parts, where the part has one. */
  partAsks?: (PullAsk | undefined)[];
  /** Every pull request the ticket's notes name, by pullKey: this request's and the ones before it. */
  named: Set<string>;
  /**
   * When the run the standing note is about began, in ms; the note's own time when the ticket
   * has no note of its start. What GitHub says happened to a pull request after this is newer
   * than the run's word.
   */
  since: number;
}

function read(issue: BoardIssue): Reading {
  const all = notesOf(issue);
  // A ticket a person started over stands as a newly sent one does, from that note on.
  const seen = notesOf(sinceStartedOver(issue));
  const last = standing(seen);
  let plan: RepoKey[] | undefined;
  let partOf = new Map<string, number>();
  let pullOf = new Map<number, PullAsk>();
  const fresh = () => {
    partOf = new Map();
    pullOf = new Map();
  };
  // Every pull request the notes ever named, from before a start over too: none of them is taken
  // for one a person opened for the ticket.
  const named = new Set<string>();
  for (const { note } of all) {
    const ask = note.kind === "pr_opened" ? readPullLink(note.prUrl) : null;
    if (ask) named.add(pullKey(ask));
  }
  const startedAt = new Map<string, string>();
  /** The newest pull request the notes name in each repository, by the repository's name. */
  const newestIn = new Map<string, PullAsk>();
  for (const { at, note } of seen) {
    if (STARTED_KINDS.includes(note.kind)) startedAt.set(note.runId, at);
    if (note.kind === "started" || note.kind === "plan_started") {
      plan = undefined;
      fresh();
    } else if (note.kind === "planned") {
      plan = note.repos;
      fresh();
    } else if (note.kind === "part_started") {
      if (plan && note.of === plan.length && note.part !== undefined) {
        partOf.set(note.runId, note.part);
      }
    } else if (note.kind === "pr_opened") {
      const ask = readPullLink(note.prUrl);
      if (!ask) continue;
      newestIn.set(ask.name, ask);
      const part = plan ? partOf.get(note.runId) : undefined;
      if (part !== undefined) pullOf.set(part, ask);
    }
  }
  const since = time((last && startedAt.get(last.note.runId)) ?? last?.at ?? "");
  if (plan) {
    const partAsks = plan.map((_, index) => pullOf.get(index + 1));
    return {
      seen,
      all,
      last,
      plan,
      part: last ? partOf.get(last.note.runId) : undefined,
      asks: partAsks.filter((ask): ask is PullAsk => ask !== undefined),
      partAsks,
      named,
      since,
    };
  }
  // A ticket without a plan has one pull request: the newest its notes name in the repository
  // its title names, which is the one a later run adds to (pullToContinue in start.ts). It stays
  // the ticket's when a later run starts, stops or fails: only a newer pull request replaces it.
  // A ticket retitled to another repository shows the one its last run opened, until a run there
  // opens its own.
  const pinned = mapTitleToRepo(issue.title)?.target.name;
  const ask =
    (pinned !== undefined ? newestIn.get(pinned) : undefined) ??
    (last?.note.kind === "pr_opened" ? readPullLink(last.note.prUrl) : null);
  return { seen, all, last, asks: ask ? [ask] : [], named, since };
}

/**
 * The ticket with its notes from its newest start over on, the note left out, and those about a
 * run named before it (sinceStartOver in messages.ts). As it is when it was never started over.
 */
export function sinceStartedOver(issue: BoardIssue): BoardIssue {
  const raws = [...issue.notes].sort((a, b) => time(a.createdAt) - time(b.createdAt));
  const after = afterStartOver(raws, (raw) => raw.body);
  return after === null ? issue : { ...issue, notes: after };
}

/** The pull requests the tickets' notes name. Home asks GitHub about these. */
export function pullsToAsk(issues: readonly BoardIssue[]): PullAsk[] {
  const asks = new Map<string, PullAsk>();
  for (const issue of issues) {
    for (const ask of read(issue).asks) asks.set(pullKey(ask), ask);
  }
  return [...asks.values()];
}

/** Why a run that ended without a pull request needs a person, in words for the card. */
const ENDED_WITHOUT: Partial<Record<NoteKind, { status: Status; detail: string }>> = {
  no_changes: { status: "blocked", detail: "The run finished without changing any files." },
  no_plan: { status: "blocked", detail: "Autopilot could not pick the repository for this ticket." },
  blocked: { status: "blocked", detail: "The run ended without pushing anything. It needs your input." },
  timed_out: { status: "failed", detail: "The run stopped at its time limit. Nothing was pushed." },
  failed: { status: "failed", detail: "The run could not finish." },
  stopped: { status: "blocked", detail: "The run was stopped before it finished." },
  interrupted: { status: "failed", detail: "AWS stopped the run before it finished." },
  worker_not_started: { status: "failed", detail: "The worker task did not start." },
  worker_quiet: { status: "failed", detail: "The worker stopped without reporting a result." },
  could_not_start: { status: "failed", detail: "Autopilot could not start." },
};

/** A run a self-hosted install stopped as it was stopped or upgraded (Note.by), in ENDED_WITHOUT's place. */
const INSTALL_STOPPED: { status: Status; detail: string } = { status: "failed", detail: "Autopilot was stopped or upgraded before the run finished." };

/**
 * Why a run out of time, or that could not finish, needs a person, when it kept Claude's work:
 * saved to the branch, or its session kept (KEPT_LINE). Null when it kept nothing.
 */
function keptOf(kind: NoteKind, body: string): string | null {
  if (kind !== "timed_out" && kind !== "failed") return null;
  const saved = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .some((line) => SAVED_LINE.test(line.trim()));
  if (!saved && !saysKept(body)) return null;
  const why = kind === "timed_out" ? "The run stopped at its time limit." : "The run could not finish.";
  return `${why} Claude's work so far is kept: trying again carries on from there.`;
}

const ACTIVITY_TEXT: Record<NoteKind, (key: string, note: Note) => string> = {
  started: (key) => `Started on ${key}`,
  plan_started: (key) => `Finding which repository ${key} needs`,
  planned: (key, note) =>
    `Picked ${note.repos?.length === 1 ? "1 repository" : `${note.repos?.length ?? 0} repositories`} for ${key}: ${(note.repos ?? []).join(", ")}`,
  no_plan: (key) => `Could not pick the repository for ${key}`,
  part_started: (key, note) => `Started on part ${note.part} of ${note.of} of ${key}`,
  pr_opened: (key) => `Opened a pull request for ${key}`,
  no_changes: (key) => `Finished ${key} without changing any files`,
  blocked: (key) => `Ended ${key} without pushing anything`,
  timed_out: (key) => `Stopped ${key} at the time limit`,
  failed: (key) => `Could not finish ${key}`,
  stopped: (key) => `Stopped ${key} before it finished`,
  interrupted: (key, note) => (note.by === "install" ? `Autopilot was stopped or upgraded before the run on ${key} finished` : `AWS stopped the run on ${key} before it finished`),
  pull_over: (key, note) => `Stopped the run on ${key}: its pull request was ${note.over ?? "merged or closed"} on GitHub`,
  worker_not_started: (key) => `The worker for ${key} did not start`,
  worker_quiet: (key) => `The worker for ${key} stopped without a result`,
  already_running: (key) => `Did not start a second run on ${key}`,
  plan_waiting: (key) => `Did not start a second run on ${key}`,
  could_not_start: (key) => `Could not start on ${key}`,
  no_repo: (key) => `Did not start on ${key}`,
  not_installed: (key) => `Did not start on ${key}`,
  busy: (key) => `Did not start on ${key}`,
  branch_exists: (key) => `Did not start on ${key}`,
  late: (key) => `Did not start on ${key}`,
  did_not_start: (key) => `Did not start on ${key}`,
};

interface Standing {
  status: Status;
  actor: "agent" | "person";
  at: string;
  /** Set when a person has to act. */
  wait?: { kind: TicketGate["kind"]; detail: string; label: string; href: string };
  /** Set when the ticket is blocked over a pull request that GitHub no longer has. */
  gone?: PullAsk;
  /** Set when a part was closed without merging while another is still open. */
  closedPart?: PullAsk;
  /** Claude's questions, when its run stopped to ask them. */
  questions?: string[];
  /** Set when this is what GitHub says of the ticket's pull requests, and not a run's own word. */
  onPulls?: true;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Pulls = ReadonlyMap<string, PullState | null>;

/**
 * Whether a pull request was over before the ticket's last run began: merged or closed before
 * `since`, or not known to GitHub. A run adds to its ticket's pull request only while that is
 * open (pullToContinue in start.ts). So a run that began after it was merged or closed is a new
 * request, with a pull request of its own to come, and that one is the earlier request's.
 */
function overBefore(ask: PullAsk, pulls: Pulls, since: number): boolean {
  const pull = pulls.get(pullKey(ask));
  return !pull || (pull.state !== "open" && time(pull.endedAt ?? "") < since);
}

/**
 * `live`: the runs whose worker ECS has as starting or running (live.ts), null when nobody can
 * tell. A run with no ending goes on while its worker does: runs have no time limit.
 */
function standingOf(
  issue: BoardIssue,
  reading: Reading,
  pulls: Pulls,
  nowMs: number,
  live: ReadonlySet<string> | null,
  /** Each repository's pull request as GitHub has it: Autopilot's own, or one a person opened for the ticket. */
  partPulls: readonly (PullAsk | undefined)[] = reading.plan ? (reading.partAsks ?? []) : reading.asks,
): Standing {
  const { last, plan, part } = reading;
  const openTicket = (detail: string) => ({
    kind: "blocked" as const,
    detail,
    label: "Open ticket",
    href: issue.url,
  });

  if (!last) {
    if (nowMs - Date.parse(issue.updatedAt) < PICKUP_GRACE_MS) {
      return { status: "queued", actor: "person", at: issue.updatedAt };
    }
    return {
      status: "blocked",
      actor: "person",
      at: issue.updatedAt,
      wait: openTicket("Autopilot has not started on this ticket."),
    };
  }

  const { note, at } = last;
  const begun = STARTED_KINDS.includes(note.kind);
  // A run that is going is shown as going, with its pull request beside it as GitHub has it.
  if (begun && !goneWithoutWord(note.runId, Date.parse(at), nowMs, live)) return { status: "agent_working", actor: "agent", at };

  // GitHub's word wins over the run's. Every pull request of the ticket was merged or closed
  // after its last run began, on GitHub, by a person or by Autopilot: that is where the ticket
  // stands, however that run ended. A run that began after them is a new request, and stands
  // by itself.
  const over = endedSince(partPulls, pulls, reading.since);
  if (over) return pullsStanding(over, pulls, at, openTicket);

  // The run was stopped because its pull request was merged or closed on GitHub: the ticket is
  // where its pull requests are, as GitHub has them; when GitHub did not answer just now, as the
  // note says. Nobody is asked for anything.
  if (note.kind === "pull_over") {
    const known = reading.asks.length > 0 && reading.asks.every((ask) => pulls.get(pullKey(ask)));
    if (known) return pullsStanding(reading.asks, pulls, at, openTicket);
    return { status: note.over === "merged" ? "merged" : "cancelled", actor: "person", at, onPulls: true };
  }

  if (begun) {
    return {
      status: "failed",
      actor: "agent",
      at,
      wait: openTicket("The run never reported a result."),
    };
  }

  // A plan between two of its parts. The next one starts within seconds, so the agent is
  // still at work. When it has not started after a while, it never will by itself.
  const parts = plan?.length ?? 0;
  const partDone = note.kind === "pr_opened" || note.kind === "no_changes";
  const comesNext =
    plan === undefined
      ? undefined
      : note.kind === "planned"
        ? 1
        : partDone && part !== undefined && part < parts
          ? part + 1
          : undefined;
  if (comesNext !== undefined) {
    if (nowMs - Date.parse(at) < PICKUP_GRACE_MS) return { status: "agent_working", actor: "agent", at };
    return {
      status: "blocked",
      actor: "agent",
      at,
      wait: openTicket(`Part ${comesNext} of ${parts} of the plan did not start.`),
    };
  }

  // The pull requests the last run was about. A plan's are its parts'. Without a plan it is the
  // ticket's one pull request, unless that was over before the run began: then the run is a new
  // request, and stands by itself.
  const mine =
    plan || note.kind === "pr_opened" ? reading.asks : reading.asks.filter((ask) => !overBefore(ask, pulls, reading.since));
  if (note.kind === "pr_opened" || (note.kind === "no_changes" && mine.length > 0)) {
    return pullsStanding(mine, pulls, at, openTicket);
  }
  // A person stopped a run that was to add to a pull request the ticket already had. The run
  // pushed nothing, so the ticket is back where GitHub has it: at its pull request.
  const addsTo = plan ? part !== undefined && reading.partAsks?.[part - 1] !== undefined : mine.length > 0;
  if (note.kind === "stopped" && addsTo) {
    return pullsStanding(mine, pulls, at, openTicket, "The run that was to add to it was stopped.");
  }

  const ended = note.kind === "interrupted" && note.by === "install" ? INSTALL_STOPPED : ENDED_WITHOUT[note.kind];
  const asked = note.kind === "blocked" || note.kind === "no_plan" ? questionsIn(last.body) : [];
  if (ended && asked.length > 0) {
    return {
      status: "blocked",
      actor: "agent",
      at,
      wait: {
        kind: "questions",
        detail: `${asked.length === 1 ? "1 question" : `${asked.length} questions`} from Claude`,
        label: "Answer",
        href: issue.url,
      },
      questions: asked,
    };
  }
  if (ended) {
    const which =
      part !== undefined && parts > 1 ? ` That was part ${part} of ${parts} of the plan.` : "";
    return {
      status: ended.status,
      actor: "agent",
      at,
      wait: openTicket(`${keptOf(note.kind, last.body) ?? ended.detail}${which}`),
    };
  }
  // What is left are the refusals. Each says in its own first line what to change.
  return { status: "blocked", actor: "agent", at, wait: openTicket(sentence(note.headline)) };
}

/**
 * The ticket's pull requests, when every repository it is done in has one, none of them is open
 * any more, and the last of them was merged or closed at or after `since`. Null otherwise: then
 * the ticket's notes say where it stands.
 */
function endedSince(partPulls: readonly (PullAsk | undefined)[], pulls: Pulls, since: number): PullAsk[] | null {
  if (partPulls.length === 0) return null;
  let latest = 0;
  const asks: PullAsk[] = [];
  for (const ask of partPulls) {
    const pull = ask ? pulls.get(pullKey(ask)) : undefined;
    if (!ask || !pull || pull.state === "open") return null;
    latest = Math.max(latest, time(pull.endedAt ?? ""));
    asks.push(ask);
  }
  return latest > 0 && latest >= since ? asks : null;
}

/**
 * Where a ticket stands once its runs are over and what is left are pull requests. The one
 * to look at is the first that is still open, in the order they are to be merged. While one is
 * open, a part closed without merging means the feature cannot be merged here as a whole: the
 * merge gate refuses it (see mergeGateOf in web/development/features.ts), and the card says so
 * in its place of a merge.
 */
function pullsStanding(
  asks: readonly PullAsk[],
  pulls: Pulls,
  at: string,
  openTicket: (detail: string) => NonNullable<Standing["wait"]>,
  /** One more sentence for the card that waits on a merge: what became of the last run. */
  after = "",
): Standing {
  return { ...whatPullsSay(asks, pulls, at, openTicket, after), onPulls: true };
}

function whatPullsSay(
  asks: readonly PullAsk[],
  pulls: Pulls,
  at: string,
  openTicket: (detail: string) => NonNullable<Standing["wait"]>,
  after: string,
): Standing {
  const found = asks.map((ask) => ({ ask, pull: pulls.get(pullKey(ask)) }));
  const gone = found.find(({ pull }) => !pull);
  if (found.length === 0 || gone) {
    return {
      status: "blocked",
      actor: "agent",
      at,
      wait: openTicket("Autopilot opened a pull request, but GitHub no longer has it."),
      gone: gone?.ask,
    };
  }
  const waiting = found.findIndex(({ pull }) => pull!.state === "open");
  const thrownAway = found.find(({ pull }) => pull!.state === "closed");
  if (waiting !== -1 && thrownAway) {
    return {
      status: "blocked",
      actor: "person",
      at,
      wait: openTicket(
        `Pull request #${thrownAway.pull!.number} in ${thrownAway.ask.name} was closed without merging, so the feature cannot be merged here as a whole. Merge or close the rest on GitHub, or try again to plan it afresh.`,
      ),
      closedPart: thrownAway.ask,
    };
  }
  if (waiting !== -1) {
    const { ask, pull } = found[waiting]!;
    const order =
      found.length > 1
        ? `Pull request #${pull!.number} in ${ask.name} is open: ${waiting + 1} of ${found.length} for this ticket. Merge them in this order.`
        : `Pull request #${pull!.number} in ${ask.name} is open.`;
    return {
      status: "needs_you",
      actor: "agent",
      at,
      wait: { kind: "ready_to_merge", detail: after ? `${order} ${after}` : order, label: "Review pull request", href: pull!.url },
    };
  }
  // None is open. The ticket is merged when all of them are, and cancelled when all were
  // closed.
  const ended = found
    .map(({ pull }) => pull!)
    .sort((a, b) => time(b.endedAt ?? "") - time(a.endedAt ?? ""));
  const merged = ended.filter((pull) => pull.state === "merged");
  const last = ended[0]?.endedAt ?? at;
  if (merged.length === ended.length) return { status: "merged", actor: "person", at: last };
  if (merged.length === 0) return { status: "cancelled", actor: "person", at: last };
  // Some of each: part of the ticket is in, and part of it was thrown away.
  const closed = ended.length - merged.length;
  return {
    status: "blocked",
    actor: "person",
    at: last,
    wait: openTicket(
      `${merged.length} of this ticket's ${ended.length} pull requests ${merged.length === 1 ? "is" : "are"} merged, and ${closed === 1 ? "one was" : `${closed} were`} closed without merging. Try again to plan what is left.`,
    ),
  };
}

/**
 * What a card that waits on a merge says once part of the feature is merged: the parts still
 * to merge, in the plan's order, as "web part still to merge". Null while none is merged.
 */
function leftToMerge(parts: readonly TicketPart[]): string | null {
  if (!parts.some((part) => part.pull?.state === "merged")) return null;
  const left = parts.flatMap((part) => (part.pull?.state === "open" ? [part.repo] : []));
  if (left.length === 0) return null;
  const names = left.length === 1 ? left[0]! : `${left.slice(0, -1).join(", ")} and ${left.at(-1)!}`;
  return `${names} ${left.length === 1 ? "part" : "parts"} still to merge`;
}

/**
 * The pull request a ticket's row is about. For a merged ticket, the one that was merged
 * last. Otherwise the one that waits, or else the one that ended last.
 */
function shownPull(
  asks: readonly PullAsk[],
  pulls: Pulls,
  status: Status,
): { ask: PullAsk; pull: PullState } | null {
  const found = asks.flatMap((ask) => {
    const pull = pulls.get(pullKey(ask));
    return pull ? [{ ask, pull }] : [];
  });
  const newestFirst = [...found].sort(
    (a, b) => time(b.pull.endedAt ?? "") - time(a.pull.endedAt ?? ""),
  );
  const merged = newestFirst.find(({ pull }) => pull.state === "merged");
  if (status === "merged" && merged) return merged;
  return found.find(({ pull }) => pull.state === "open") ?? newestFirst[0] ?? null;
}

/** What Home shows besides Autopilot's own tickets. Each part is left out when it is not given. */
export interface Surroundings {
  teamKey: string;
  /** The team's open tickets: the backlog and its numbers. */
  open?: OpenTickets;
  /** Open and merged pull requests. Null when GitHub has not answered. */
  github?: GitHubMirror | null;
  repos?: RepoReadiness[];
  /** Whether ECS answered (or, without AWS, the runner). With it, Home shows the setup checklist. */
  aws?: boolean;
  /** Where workers run without AWS (setup.ts, runnerOf). Left out: ECS. */
  runner?: RunnerName | null;
  /**
   * Whether Figma is connected; null when that is not known. Left out, the backlog is judged
   * without it, and the checklist says it is not known.
   */
  figma?: boolean | null;
}

/**
 * Works Home out. `pulls` holds GitHub's answer for each pull request that was asked about.
 * `around` adds what Home shows on a day with no runs: the backlog, the numbers, merges,
 * the repositories' checks and the setup checklist.
 */
export function buildHome(
  issues: readonly BoardIssue[],
  pulls: Pulls,
  nowMs: number,
  around?: Surroundings,
  live: ReadonlySet<string> | null = null,
  /**
   * The pull requests GitHub has under each ticket's key, by the ticket's key (pullsNaming in
   * ground-truth.ts). `pulls` says how each stands. Left out, a ticket has the pull requests
   * its notes name, and no others.
   */
  found?: ReadonlyMap<string, readonly PullAsk[]>,
): HomeScreen & { inFlight: InFlightRun[]; cards: Record<string, CardFacts> } {
  const tickets: TicketRow[] = [];
  const gates: Gate[] = [];
  const events: ActivityEvent[] = [];
  const inFlight: InFlightRun[] = [];
  const cards: Record<string, CardFacts> = {};

  for (const issue of issues) {
    // Linear is not trusted to hand out only its own addresses.
    if (!/^https:\/\/linear\.app\//.test(issue.url)) continue;

    const mapped = mapTitleToRepo(issue.title);
    const reading = read(issue);
    const { last } = reading;

    const refOf = (ask: PullAsk | undefined): PullRef | null => {
      const pull = ask ? pulls.get(pullKey(ask)) : undefined;
      if (!ask || !pull) return null;
      return {
        repo: `${ask.owner}/${ask.name}`,
        number: pull.number,
        url: pull.url,
        state: pull.state,
      };
    };
    const keyOf = (ask: PullAsk | undefined) =>
      ask ? repositories().find((target) => target.name === ask.name)?.key : undefined;
    const stateOf = (ask: PullAsk | undefined) => (ask ? pulls.get(pullKey(ask))?.state : undefined);

    // The pull requests GitHub has under the ticket's key that its notes do not name: a person
    // opened them for the ticket. They are shown where they belong, and one that was merged
    // counts as merged. None of them is Autopilot's to merge or to change, so none makes a card.
    const others = (found?.get(issue.identifier) ?? []).filter(
      (ask) => !reading.named.has(pullKey(ask)) && stateOf(ask) !== undefined && keyOf(ask) !== undefined,
    );
    // The repositories the ticket is done in: its plan's, or the one its title names, or else
    // the ones GitHub has a pull request of it in.
    const repos: RepoKey[] =
      reading.plan ??
      (mapped
        ? [mapped.target.key]
        : repositories().map((target) => target.key).filter((key) =>
            [...reading.asks, ...others].some((ask) => keyOf(ask) === key),
          ));
    // Each repository's pull request as GitHub has it. Autopilot's own while it is open or
    // merged; else one a person opened there for the ticket, an open one before a merged one;
    // else Autopilot's own, closed.
    const partPulls = repos.map((key, index): PullAsk | undefined => {
      const own = reading.plan
        ? reading.partAsks?.[index]
        : mapped
          ? reading.asks[0]
          : reading.asks.find((ask) => keyOf(ask) === key);
      if (stateOf(own) === "open" || stateOf(own) === "merged") return own;
      const there = others.filter((ask) => keyOf(ask) === key);
      const merged = there
        .filter((ask) => stateOf(ask) === "merged")
        .sort((a, b) => time(pulls.get(pullKey(b))?.endedAt ?? "") - time(pulls.get(pullKey(a))?.endedAt ?? ""));
      return there.find((ask) => stateOf(ask) === "open") ?? merged[0] ?? own;
    });
    const all = partPulls.filter((ask): ask is PullAsk => ask !== undefined);

    let now = standingOf(issue, reading, pulls, nowMs, live, partPulls);
    // A run that is going is shown as going whatever follows: Home's in-flight card.
    const going = now.status === "agent_working";
    // Autopilot's own pull request was closed without merging, and a person has one for the
    // ticket. Open: the ticket is not over, and waits on that one. Merged: so is the ticket.
    if (now.status === "cancelled") {
      const theirs = all.map((ask) => pulls.get(pullKey(ask)));
      const merged = theirs.find((pull) => pull?.state === "merged");
      if (theirs.some((pull) => pull?.state === "open")) {
        now = { status: "needs_you", actor: "person", at: now.at, onPulls: true };
      } else if (merged) {
        now = { status: "merged", actor: "person", at: merged.endedAt ?? now.at, onPulls: true };
      }
    }
    // What Linear says of the ticket wins. One it shows as cancelled, or as a duplicate, is not
    // waiting for anybody. Nor is one shown as done, with two exceptions: Linear marks a ticket
    // done when its first pull request merges, so a pull request of it that is still open waits
    // on a person, or half a feature would sit in production unnoticed; and a run that is still
    // going is shown as going. Done with something merged and nothing open is merged, whatever
    // became of the rest. Done with nothing merged is done, as Linear has it: not cancelled.
    const done = issue.stateType === "completed";
    const dropped = issue.stateType === "canceled" || issue.stateType === "duplicate";
    const stillToMerge = done && (now.wait?.kind === "ready_to_merge" || now.closedPart !== undefined);
    if ((dropped || (done && !stillToMerge && !going)) && now.status !== "merged") {
      const somethingIn = done && all.some((ask) => stateOf(ask) === "merged");
      now = {
        status: dropped ? "cancelled" : somethingIn ? "merged" : "done",
        actor: "person",
        at: issue.updatedAt,
        onPulls: true,
      };
    }

    // While a run's own word stands on a ticket without a plan (it goes, it stopped, it asks),
    // the ticket shows the pull request that run is about. One that was over before the run
    // began is the earlier request's: this run will have its own, and until then there is none.
    const runStands = now.onPulls !== true && reading.plan === undefined;
    const showing = runStands
      ? partPulls.map((ask) => (ask && overBefore(ask, pulls, reading.since) ? undefined : ask))
      : partPulls;

    // The pull request the row is about. None when the ticket is blocked over one that
    // GitHub no longer has.
    const shown = now.gone
      ? null
      : shownPull(
          showing.filter((ask): ask is PullAsk => ask !== undefined),
          pulls,
          now.status,
        );
    const parts: TicketPart[] = repos.map((key, index) => ({ repo: key, pull: refOf(showing[index]) }));

    // The title's own repository. For a planned ticket, the one its state is about: the
    // repository of the pull request that is gone or that waits, or of the part the last
    // note is about.
    const aboutPulls = now.status === "needs_you" || now.status === "merged" || now.closedPart !== undefined;
    const repo =
      mapped?.target.key ??
      keyOf(now.gone) ??
      (aboutPulls ? keyOf(shown?.ask) : undefined) ??
      reading.plan?.[(reading.part ?? 1) - 1] ??
      reading.plan?.[0] ??
      null;
    tickets.push({
      key: issue.identifier,
      title: mapped?.rest || issue.title,
      url: issue.url,
      repo,
      status: now.status,
      updatedAt: now.at,
      actor: now.actor,
      pull: refOf(shown?.ask),
      parts,
    });

    // A run that is going: the in-flight card. Between two parts of a plan there is none.
    const run = last?.note;
    if (going && last && run && STARTED_KINDS.includes(run.kind)) {
      inFlight.push({
        runId: run.runId,
        ticketKey: issue.identifier,
        ticketTitle: mapped?.rest || issue.title,
        ticketUrl: issue.url,
        repo:
          run.kind === "part_started"
            ? (reading.plan?.[(run.part ?? 1) - 1] ?? null)
            : run.kind === "started"
              ? (mapped?.target.key ?? null)
              : null,
        kind: run.kind === "plan_started" ? "plan" : "code",
        part:
          run.kind === "part_started" && run.part !== undefined && run.of !== undefined
            ? { part: run.part, of: run.of }
            : null,
        startedAt: last.at,
        phase: null,
        doing: null,
        command: null,
        filesChanged: null,
      });
    }

    if (now.wait) {
      const id = `${issue.identifier}:${last?.note.runId ?? "none"}`;
      cards[id] = { line: null, questions: now.questions ?? [] };
      gates.push({
        id,
        kind: now.wait.kind,
        ticketKey: issue.identifier,
        ticketTitle: mapped?.rest || issue.title,
        ticketUrl: issue.url,
        repo,
        parts,
        detail: (now.wait.kind === "ready_to_merge" && leftToMerge(parts)) || now.wait.detail,
        action: { label: now.wait.label, href: now.wait.href },
        waitingSince: now.at,
      });
    }

    for (const { id, at, note } of reading.all) {
      events.push({
        id,
        at,
        actor: "agent",
        who: null,
        text: ACTIVITY_TEXT[note.kind](issue.identifier, note),
        url: (note.kind === "pr_opened" && readPullLink(note.prUrl)?.url) || issue.url,
        ticketKey: issue.identifier,
      });
    }
    for (const ask of reading.asks) {
      const pull = pulls.get(pullKey(ask));
      if (!pull || pull.state === "open" || !pull.endedAt) continue;
      events.push({
        id: `pull:${pullKey(ask)}`,
        at: pull.endedAt,
        actor: "person",
        who: pull.mergedBy,
        text:
          pull.state === "merged"
            ? `Merged the pull request for ${issue.identifier}`
            : `Closed the pull request for ${issue.identifier}`,
        url: pull.url,
        ticketKey: issue.identifier,
      });
    }
  }

  const github = around?.github ?? null;
  if (around && github) {
    const said = new Set(events.map((event) => event.id));
    for (const { repo, owner, name, pull } of github.merged) {
      const id = `pull:${pullKey({ owner, name, number: pull.number })}`;
      // Autopilot's own line for its pull request says more: its ticket, and who merged it.
      if (said.has(id)) continue;
      const ticket = ticketOf(pull, around.teamKey);
      const title = pull.title.replace(/\s+/g, " ").trim().slice(0, 200);
      events.push({
        id,
        at: pull.mergedAt,
        actor: "person",
        who: pull.author,
        text: `${ticket && !title.toUpperCase().includes(ticket) ? `${ticket} · ` : ""}${repoWord(repo)} #${pull.number} merged${title ? `: ${title}` : ""}`,
        url: pull.url,
      });
    }
  }

  const weekAgo = nowMs - 7 * DAY_MS;
  return {
    running: true,
    gates: gates.sort((a, b) => time(a.waitingSince) - time(b.waitingSince)),
    pipeline: STATUS_ORDER.map((status) => ({
      status,
      count: tickets.filter((ticket) => ticket.status === status).length,
    })),
    tickets: tickets.sort(newestTicketFirst),
    activity: events.sort((a, b) => time(b.at) - time(a.at)).slice(0, ACTIVITY_EVENTS),
    generatedAt: new Date(nowMs).toISOString(),
    ...(around?.open
      ? {
          ...backlogOf(around.open, github, around.figma),
          backlogAt: new Date(around.open.at ?? nowMs).toISOString(),
        }
      : {}),
    ...(around && "github" in around
      ? {
          githubAt: github ? new Date(github.at).toISOString() : null,
          shippedWeek: github ? github.merged.filter((entry) => time(entry.pull.mergedAt) >= weekAgo).length : null,
        }
      : {}),
    ...(around?.repos ? { repos: around.repos } : {}),
    ...(around?.aws !== undefined
      ? {
          setup: setupOf({
            issues,
            teamKey: around.teamKey,
            github: github !== null,
            aws: around.aws,
            runner: around.runner ?? null,
            figma: around.figma ?? null,
          }),
        }
      : {}),
    inFlight: inFlight.sort((a, b) => time(a.startedAt) - time(b.startedAt)),
    cards,
  };
}

const DAY_MS = 86_400_000;

/** The notes that say a run began. */
const STARTED_KINDS: readonly NoteKind[] = ["started", "plan_started", "part_started"];


const carriesLabel = (labels: readonly string[]) =>
  labels.some((name) => name.trim().toLowerCase() === TRIGGER_LABEL);

/**
 * The open tickets that do not carry the label, each judged by the rules, and the three
 * numbers. A ticket with the label is Autopilot's already: the tickets table shows it. With
 * Figma's state, a UI ticket that links a design waits for Figma.
 */
function backlogOf(
  open: OpenTickets,
  github: GitHubMirror | null,
  figma: boolean | null | undefined,
): Pick<HomeData, "backlog" | "summary" | "suggested"> {
  const backlog: BacklogRow[] = open.issues
    // Linear is not trusted to hand out only its own addresses.
    .filter((issue) => /^https:\/\/linear\.app\//.test(issue.url))
    .filter((issue) => !carriesLabel(issue.labels))
    .map((issue) => {
      const mapped = mapTitleToRepo(issue.title);
      return {
        key: issue.identifier,
        title: mapped?.rest || issue.title,
        url: issue.url,
        repo: mapped?.target.key ?? null,
        priority: issue.priority,
        assignee: issue.assignee ?? null,
        updatedAt: issue.updatedAt,
        ...judge({ ...issue, figma }),
      };
    })
    .sort(newestTicketFirst);
  const ready = backlog.filter((row) => row.readiness === "ready");
  return {
    backlog,
    summary: {
      openTickets: open.issues.length,
      more: open.more,
      ready: ready.length,
      openPulls: github?.openPulls ?? null,
      merged30: github?.merged.length ?? null,
      ...(github?.pullsMore ? { pullsMore: true } : {}),
      ...(github?.mergedMore ? { mergedMore: true } : {}),
    },
    suggested: [...ready].sort(byUrgency)[0]?.key ?? null,
  };
}

/**
 * The team's open tickets. When Linear cannot list them, the last list is used, and its age
 * is told; there is none before the first. After a failure Linear is asked again a minute
 * later, not at every look at Home.
 */
export async function readOpen(deps: Deps, linear: LinearPort): Promise<OpenTickets | undefined> {
  const kept = deps.webMemory.open;
  if (deps.now() < (deps.webMemory.openRetry ?? 0)) return kept;
  try {
    const answer = await linear.openIssues({ teamKey: deps.env.teamKey, first: OPEN_TICKETS });
    const fresh: OpenTickets = { issues: answer.issues, more: answer.more, at: deps.now() };
    deps.webMemory.open = fresh;
    deps.webMemory.openRetry = undefined;
    return fresh;
  } catch (error) {
    deps.webMemory.openRetry = deps.now() + OPEN_RETRY_MS;
    deps.recent.note("GET /api/home", `Linear could not list the open tickets: ${safeReason(error)}`);
    return kept;
  }
}

/** Linear, GitHub or AWS could not be asked. The web app names the one that failed. */
export class UpstreamError extends Error {
  readonly connector: "Linear" | "GitHub" | "AWS";
  override readonly cause: unknown;
  constructor(connector: "Linear" | "GitHub" | "AWS", cause: unknown) {
    // Autopilot's own record of its notes is in its storage, read beside Linear: its failure is the storage's.
    const store = cause instanceof CopyUnreadable;
    super(`${store ? "AWS" : connector} could not be asked`);
    this.name = "UpstreamError";
    this.connector = store ? "AWS" : connector;
    this.cause = store ? cause.cause : cause;
  }
}

const MERGED_KEPT = 500;
const AT_ONCE = 6;

/** Asks GitHub how each pull request stands. One that was merged is never asked about again. */
export async function askGitHub(asks: readonly PullAsk[], deps: Deps): Promise<Map<string, PullState | null>> {
  const memory = deps.webMemory;
  const answers = new Map<string, PullState | null>();
  const open: PullAsk[] = [];
  for (const ask of asks) {
    const merged = memory.merged.get(pullKey(ask));
    if (merged) answers.set(pullKey(ask), merged);
    else open.push(ask);
  }

  // One token for each repository, fetched once even when several pull requests need it.
  const tokens = new Map<string, Promise<string>>();
  const tokenFor = (ask: PullAsk) => {
    const repo = `${ask.owner}/${ask.name}`;
    let token = tokens.get(repo);
    if (!token) tokens.set(repo, (token = keptRepoToken(deps, ask.owner, ask.name, "pulls")));
    return token;
  };

  for (let i = 0; i < open.length; i += AT_ONCE) {
    await Promise.all(
      open.slice(i, i + AT_ONCE).map(async (ask) => {
        const pull = await deps.repo(await tokenFor(ask), ask.owner, ask.name).pull(ask.number);
        answers.set(pullKey(ask), pull);
        if (pull?.state === "merged") {
          if (memory.merged.size >= MERGED_KEPT) memory.merged.clear();
          memory.merged.set(pullKey(ask), pull);
        }
      }),
    );
  }
  return answers;
}

/** Autopilot's latest tickets, each with all its notes: what Home is built from, and what the tick reads (tick.ts). */
export async function readBoard(deps: Deps): Promise<BoardIssue[]> {
  const linear = await deps.linear();
  const issues = await linear.board({
    teamKey: deps.env.teamKey,
    label: TRIGGER_LABEL,
    marker: NOTE_MARKER,
    tickets: HOME_TICKETS,
    notes: NOTES_PER_TICKET,
  });
  // A ticket that fills what the board brings along may have more, and Home needs a plan
  // from its start: the first pull request to merge may be an old one. Those are few.
  for (const issue of issues) {
    if (issue.notes.length < NOTES_PER_TICKET) continue;
    issue.notes = await linear.notes(issue.id, NOTE_MARKER);
  }
  return issues;
}

/** Home being read now, by copy of the function: two who ask at one moment share the one read. */
const reading = new WeakMap<Deps["webMemory"], Promise<HomeScreen>>();

/**
 * Home as it is now, or as it was a few seconds ago. A reader that can do with an older answer,
 * such as the sidebar's count, says how old it may be: but none is given an answer from before
 * something changed (stamp.ts).
 */
export async function loadHome(deps: Deps, maxAgeMs: number = HOME_TTL_MS): Promise<HomeScreen> {
  const kept = deps.webMemory.home;
  if (kept && sinceChange(deps, kept.at) && deps.now() - kept.at < Math.max(maxAgeMs, HOME_TTL_MS)) return kept.data;
  // The frame asks for Home's cards and for a count from them in the same moment.
  const memory = deps.webMemory;
  let going = reading.get(memory);
  if (!going) {
    going = readHome(deps).finally(() => reading.delete(memory));
    reading.set(memory, going);
  }
  return going;
}

async function readHome(deps: Deps): Promise<HomeScreen> {
  let issues: BoardIssue[];
  let open: OpenTickets | undefined;
  try {
    // Autopilot's own tickets are what Home is for: without them it fails. The open tickets
    // are not: without them Home goes without the backlog and its numbers.
    // Both reads are waited on together: were Linear's client awaited inside the list, a failure to
    // make it would leave the board's read with no one waiting on it, and end the API's process.
    [issues, open] = await Promise.all([readBoard(deps), (async () => readOpen(deps, await deps.linear()))()]);
  } catch (error) {
    throw new UpstreamError("Linear", error);
  }
  // Whose each ticket is, as Linear gave it with them: the lists are cut by it (web/team/mine.ts).
  keepIssueAssignees(deps, issues);
  if (open) keepIssueAssignees(deps, open.issues.map((issue) => ({ identifier: issue.identifier, assignee: issue.assignedTo })), open.at);

  // ECS's tasks, for the sessions that wait on a person and for the runs whose task stopped
  // without a word: those are said on their tickets now, and started again when they may be
  // (settleStopped). Home goes without both when ECS cannot be asked.
  const tasks = await deps.launcher.recentTasks().catch(() => null);
  if (tasks) {
    for (const issue of await settleStopped(issues, tasks, deps)) {
      issue.notes = await (await deps.linear())
        .notes(issue.id, NOTE_MARKER)
        .catch(() => issue.notes);
    }
  }

  let pulls: Map<string, PullState | null>;
  try {
    pulls = await askGitHub(pullsToAsk(issues), deps);
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }

  // None of these fails Home. Each keeps its last answer when its service does not answer;
  // Figma's state is not known when Settings cannot be read in time.
  const [github, repos, aws, figma, lists] = await Promise.all([
    readGitHub(deps),
    checkRepos(deps),
    awsAnswers(deps),
    figmaConnected(deps),
    openLists(deps),
  ]);
  // What GitHub has under each ticket's key besides what its notes name: see ground-truth.ts.
  const found = foundPulls(issues, pulls, deps.env.teamKey, lists, github);
  const built = buildHome(
    issues,
    pulls,
    deps.now(),
    { teamKey: deps.env.teamKey, open, github, repos, aws, runner: runnerOf(deps.env.runtime), figma },
    liveRuns(tasks),
    found,
  );
  const [live, parked, fixes, held, security] = await Promise.all([
    tasks ? sessionGates(deps, built.tickets, tasks).catch((): SessionGate[] => []) : [],
    parkedGates(deps, built.gates).catch((): SessionGate[] => []),
    // A pull request whose merge conflicts Claude fixes is an agent's work (fixing.ts). Loaded
    // when asked: the fixer leads back here through the task launcher.
    import("./web/development/fixing").then(async ({ readFixes, withFixes }) => ({ withFixes, fixes: await readFixes(deps) })),
    // Tickets held for the tickets that block them (held.ts): they wait, and ask nobody anything.
    // With the batches whose order is worked out (batches.ts), for what Waiting to start says of theirs.
    import("./held").then(async ({ readHeld, withHeld }) => {
      const [entries, record] = await Promise.all([readHeld(deps), import("./waits").then(({ readWaitsRecordOrUnknown }) => readWaitsRecordOrUnknown(deps))]);
      return { withHeld, entries, batches: record.batches };
    }),
    // Security's card: one read of its summary. Home goes without it when that cannot be read.
    homeSecurity(deps).catch(() => undefined),
  ]);
  // A run that has just paused may still be listed as going: its card is the same.
  const fixed = held.withHeld(
    fixes.withFixes(withSessions(built, [...live, ...parked.filter((gate) => !live.some((one) => one.id === gate.id))]), fixes.fixes),
    held.entries,
    held.batches,
  );
  // Insights' daily line: Home's four numbers as counted now, the first build of the day. Its
  // read also gives the numbers a week ago.
  await keepHomeDay(deps, {
    openTickets: built.summary?.openTickets ?? null,
    ready: built.summary?.ready ?? null,
    openPulls: github?.openPulls ?? null,
    shippedWeek: built.shippedWeek ?? null,
    drafts: github?.openDetail?.drafts ?? null,
    oldestOpenAt: github?.openDetail?.oldestAt ?? null,
  });
  // Insights' rows: tickets over without a merge, from the board read above when it is whole.
  await keepBoardDrops(deps, issues, issues.length < HOME_TICKETS);
  const weekAgo = await homeWeekAgo(deps);
  // A merge Autopilot made by itself (Settings, Runs' "Merge automatically") is Autopilot's line,
  // not a person's. Read only when there is a merge to tell of.
  const anyMerge = fixed.activity.some((event) => event.id.startsWith("pull:") && event.text.startsWith("Merged "));
  const auto = anyMerge ? await import("./web/development/auto-merge").then(async ({ autoMergedIndex }) => await autoMergedIndex(deps)) : new Map();
  const data = {
    ...(security ? { ...fixed, security } : fixed),
    ...(auto.size > 0 ? { activity: withAutoMerges(fixed.activity, auto) } : {}),
    // Insights' additions: the four numbers a week ago, and what the open pull requests are.
    ...(weekAgo ? { weekAgo } : {}),
    openPullsDetail: github?.openDetail ? { drafts: github.openDetail.drafts, oldestAt: github.openDetail.oldestAt } : null,
  };
  deps.webMemory.home = { at: deps.now(), data };
  return data;
}

/**
 * Home's activity with each merge Autopilot made by itself told as its own: "Autopilot merged the
 * pull request for ENG-310 by itself, in octo-cat's name", not as a person's merge.
 */
export function withAutoMerges(activity: readonly ActivityEvent[], auto: ReadonlyMap<string, { ticket: string; as: string | null }>): ActivityEvent[] {
  return activity.map((event) => {
    const merged = event.id.startsWith("pull:") ? auto.get(event.id.slice("pull:".length)) : undefined;
    if (!merged || !event.text.startsWith("Merged ")) return event;
    const name = merged.as === null ? "as its GitHub App" : `in ${merged.as}'s name`;
    return { ...event, actor: "agent" as const, who: null, text: `Merged the pull request for ${merged.ticket} by itself, ${name}` };
  });
}

/**
 * Home with a card for each coding run whose session waits on the person (sessions.ts in the
 * live run area), among the other cards by how long each has waited. They are read from ECS and
 * the bucket, not from the ticket: when those cannot be read, Home goes without them. A run that
 * left its ask for later has a ticket that stopped with questions: the session's card stands in
 * for that ticket's questions card, whose id names the run.
 */
export function withSessions<T extends HomeData & { cards?: Record<string, CardFacts> }>(home: T, sessions: readonly SessionGate[]): T {
  if (sessions.length === 0) return home;
  const replaced = new Set(sessions.map((gate) => `${gate.ticketKey}:${gate.runId}`));
  const cards = { ...home.cards };
  for (const id of replaced) delete cards[id];
  for (const gate of sessions) {
    const ask = gate.ask;
    const review = ask?.kind === "plan" ? ask.plan.review : undefined;
    cards[gate.id] = {
      line: review ? REVIEW_LINE[review.verdict] : null,
      questions: ask?.kind === "questions" ? ask.questions.map((question) => question.question) : [],
    };
  }
  const kept = home.gates.filter((gate) => !(gate.kind === "questions" && replaced.has(gate.id)));
  return {
    ...home,
    gates: [...kept, ...sessions].sort((a, b) => time(a.waitingSince) - time(b.waitingSince)),
    cards,
  };
}

const REVIEW_LINE: Record<ReviewVerdict, string> = {
  approved: "Codex approved the plan",
  changes: "Codex asked for changes to the plan",
  blocked: "Codex did not approve the plan",
};
