import type { Plan, RepoCandidate, RepoChoice } from "./plan";
import type { TicketHistory } from "./history";
import type { ResumePoint, SharedResume } from "./resume";
import type { LimitWait } from "./plan-limit";
import type { SessionUsage } from "./usage";
import type { RunStep } from "./insights-steps";
import type { EndReason } from "./run-record";
import type { RepoKey } from "./web";
import type { RunSkills } from "./skill-library";
import type { SignInSeen } from "./usage-status";
import type { ClaudePlan } from "./claude-plan";
import type { LinkedTicket, OtherRepository } from "./run-context";

/** What the control function hands a worker when the worker asks for its input. */
export type WorkerInput = RunInput | PlanInput;

/** The input of a coding run. */
export interface RunInput {
  runId: string;
  issue: {
    id: string;
    /** For example ENG-123. */
    key: string;
    title: string;
    description: string;
    url: string;
  };
  repo: {
    owner: string;
    name: string;
    cloneUrl: string;
    defaultBranch: string;
  };
  /** The only branch this run may push. */
  branch: string;
  /**
   * Set when this run adds to the ticket's open pull request, by its number: the branch is that
   * pull request's, and the run pushes to it fast-forward only, with a lease on the commit it
   * found there.
   */
  continues?: number;
  /**
   * With `continues`: what people asked of that pull request on the ticket since Autopilot last
   * wrote that it opened it or added to it, oldest first. Ticket comments, untrusted like the
   * ticket: the newest MAX_REQUESTED of them, each cut to MAX_REQUESTED_CHARS; for a worker
   * that says it takes the wider shape (RequestedTakes), a request for changes in several
   * comments whole besides, and each cut to REQUESTED_WIDE.chars.
   */
  requested?: string[];
  github: GitHubAccess;
  /** Identity for the commit. */
  author: { name: string; email: string };
  /** Set when the ticket was planned and this run does one part of the plan. */
  plan?: PartOfPlan;
  /** MCP servers this run may use. Left out when there are none. */
  tools?: RunTool[];
  /**
   * The ticket's page in Autopilot's web app, where its run and the run's screenshots show:
   * the pull request links to it. Left out while the web app is not set up.
   */
  runPage?: string;
  /**
   * Set when this run picks up the Claude Code session of the ticket's run before it, which
   * stopped with Claude's questions (resume.ts). Left out, the run starts afresh.
   */
  resume?: ResumePoint;
  /**
   * Set instead of `resume` when the bucket keeps no session of the run this one picks up: its
   * worker was lost before it could keep one. The worker picks up that run's last save on the
   * shared disk, when there is one (core's resume.ts).
   */
  resumeShared?: SharedResume;
  /**
   * Set when the branch holds the work an earlier run of the ticket saved there as it stopped,
   * by that commit (CodeClaims.saved). The run starts from it when the branch is still there
   * at that commit, pushes on top of it, and opens the pull request.
   */
  saved?: string;
  /**
   * What the run is told of the ticket's earlier runs: the questions they asked and the person's
   * answers, the plan the person approved, the notes they left for the next run, and how each
   * ended (core's history.ts). Left out when there is nothing to tell.
   */
  history?: TicketHistory;
  /**
   * Set when the ticket's run before this one left a session this run does not pick up: why, in a
   * few words. The run's page says so as the run starts afresh.
   */
  afresh?: { runId: string; why: string };
  /**
   * The repository's settings for skills when the run started (Settings → Skills), and the skill
   * picked for the ticket: core's skill-library.ts. Left out by a control function from before;
   * the worker then goes by defaultRunSkills.
   */
  skills?: RunSkills;
  /**
   * The run whose settings `skills` and the task's author are: this run's own, read as it was
   * started, or those of the run whose session it goes on from. Left out when they were read only
   * now (a run started before settings were kept). A run that picks a session up from the shared
   * disk goes by that save's settings when it holds them and they are another run's.
   */
  settingsOf?: string;
  /** The ticket's own pick chose the task's model and effort: they hold, whatever session the run picks up. */
  authorPicked?: true;
  /**
   * The tickets linked to this one (run-context.ts): Linear's blocks and related links, and the
   * tickets it starts after in Autopilot, each with where it stands. At most CONTEXT_LIMITS.linked.
   * Left out when there are none, or they could not be read: they never hold a start back.
   */
  linked?: LinkedTicket[];
  /** The other repositories in Settings, which the run may read and never change (run-context.ts). Left out when there are none. */
  others?: OtherRepository[];
}

/**
 * The most comments RunInput.requested carries, and the most characters of each, for every
 * worker: one that does not say what it takes (a worker from before workers said), or says less
 * than REQUESTED_WIDE, is given exactly this.
 */
export const MAX_REQUESTED = 10;
export const MAX_REQUESTED_CHARS = 4_000;

/**
 * How much of RunInput.requested a worker takes: how many texts, and how many characters of
 * one. A worker says so in the body of its POST /runs/input ({ requested: RequestedTakes }),
 * and holds its input to it.
 */
export interface RequestedTakes {
  texts: number;
  chars: number;
}

/**
 * The most a control function sends a worker that says it takes it, and never more, whatever
 * the worker says: the newest MAX_REQUESTED comments and, where the oldest of them is a later
 * part of a request for changes posted as several, the parts before it back to its first (a
 * request is at most REQUESTED_PARTS_MAX comments, review-findings.ts); each long enough for a
 * comment's first line (CHANGES_HEAD_ROOM) and a whole note (THREAD_POST_MAX). A test holds the
 * numbers to those.
 */
export const REQUESTED_WIDE: Readonly<RequestedTakes> = { texts: 19, chars: 4_100 };

/**
 * An MCP server a coding run may use, as a person set it up in Settings. Its token is not
 * here: the worker has every token in its own environment (AUTOPILOT_MCP_TOKENS) and picks
 * this one by `tokenKey`. What a server answers is untrusted, like ticket text.
 */
export interface RunTool {
  /** The server's id in Settings, and its name in Claude Code's MCP configuration. */
  id: string;
  /** A remote server's address. Always https. */
  url: string;
  access: "read" | "write";
  /** The key of its token in AUTOPILOT_MCP_TOKENS. Null when it needs none. */
  tokenKey: string | null;
}

/** One part of a plan, as the coding run that does it is told. */
export interface PartOfPlan {
  /** Which part this run does, counted from 1. */
  part: number;
  of: number;
  /** What the repository check says this run's repository's part is. */
  task: string;
  /** What the ticket leaves open for this part: the coding run asks the person about each, with choices. */
  askAbout?: string[];
  /** The plan's other parts, in the plan's order. For reference: this run does none of them. */
  others: OtherPart[];
  /** What the ticket needs that Autopilot does not do. */
  outside: string[];
}

export interface OtherPart {
  /** Counted from 1. */
  part: number;
  /** owner/name */
  repo: string;
  task: string;
  /** Set once that part has a pull request. */
  pullUrl?: string;
  /** What that pull request changes, as a diff. Left out when it could not be read. */
  diff?: string;
  /** True when only the start of the diff is here. */
  diffCut?: boolean;
}

/** The input of a planning run: the ticket, and every repository to read. */
export interface PlanInput {
  kind: "plan";
  runId: string;
  issue: RunInput["issue"];
  repos: PlanRepo[];
  /** Reads those repositories. It can write to none. */
  github: GitHubAccess;
  /**
   * The person's answer to the check's question on this ticket before, when the check before
   * this one could not tell the repository and asked: it decides.
   */
  chosen?: RepoChoice;
}

export interface PlanRepo {
  key: RepoKey;
  owner: string;
  name: string;
  /** A few words on what lives there. */
  what: string;
  cloneUrl: string;
  defaultBranch: string;
}

/** A short-lived token limited to one repository. */
export interface GitHubAccess {
  token: string;
  expiresAt: string;
}

/** "planned" is how a planning run ends well. A coding run never reports it. */
export type RunStatus =
  | "pr_opened"
  | "no_changes"
  | "planned"
  | "blocked"
  | "failed"
  | "timed_out";

/** What a worker reports when it ends. */
export interface RunResult {
  status: RunStatus;
  /** One or two sentences a person can act on. */
  summary: string;
  prUrl?: string;
  prNumber?: number;
  /** Paths or rule names behind a "blocked" status. */
  details?: string[];
  /** The last lines of the worker's own log, already redacted. Sent on failure only. */
  logTail?: string;
  /**
   * True when the task was told to stop from outside (Stop run, or ECS) and that cut the run
   * short. With "pr_opened", the pull request stands and only what came after it was skipped.
   */
  stopped?: boolean;
  /** With "planned": the plan. */
  plan?: Plan;
  /**
   * With "blocked", for a repository check that could not tell the repository: the ones it may
   * be, each with a line on why. The control function asks the person which, with these as the
   * options.
   */
  candidates?: RepoCandidate[];
  /**
   * With "blocked": nobody answered Claude in the time a session waits, and its question stays
   * open on the run's page for later. The answer starts the ticket's next run.
   */
  paused?: boolean;
  /**
   * With "blocked", "timed_out" or "failed", for a coding run: the commit the run saved Claude's
   * work to, on its branch. The next run starts from it.
   */
  saved?: string;
  /**
   * For a coding run: what Claude Code left for the ticket's next run, in its own words (its
   * report's notes). Kept with the ticket, whatever the run ended with (core's history.ts).
   */
  notes?: string;
  /**
   * With "blocked", for a run that adds to an open pull request: that pull request was merged or
   * closed on GitHub while the run worked, so nothing was pushed to it. The run is over, not
   * stuck: it needs nobody, and is not a failure.
   */
  pullOver?: boolean;
  /** What each Claude Code session of the run used, however the run ended (usage.ts). */
  usage?: SessionUsage[];
  /** Each wait of the run on the Claude plan's limit, however the run ended (plan-limit.ts). */
  waits?: LimitWait[];
  /** How each agent signed in, as the worker saw it (usage-status.ts). Older workers leave it out. */
  signIn?: SignInSeen;
  /**
   * The run's steps, folded from its own events (insights-steps.ts), however it ended, and how many
   * were left out in the middle to keep the bound. Older workers leave them out.
   */
  steps?: RunStep[];
  stepsCut?: number;
  /** Why it ended, when the worker knows better than its status: see WORKER_END_REASONS (run-record.ts). */
  reason?: EndReason;
  /**
   * With "blocked", "timed_out" or "failed", for a coding run: the save made as the run stopped is
   * on the shared disk, holding Claude's session. When the bucket keeps none, the ticket's next
   * run goes on from that save. With "pr_opened" or "no_changes" too, when the bucket did not get
   * the session's files: the run's own folder then stays on the disk.
   */
  sharedKept?: boolean;
  /**
   * Whether the run's Claude Code reached the Claude API through the relay that keeps Claude's
   * sign-in out of the reach of the commands it runs (the worker's claude-relay.ts). Left out by
   * a run that never started Claude Code, and by older workers.
   */
  claudeRelay?: ClaudeRelayFact;
  /**
   * Whose Claude plan its Claude Code used, as the control function told the worker (Team, step
   * 3): a person's own token, or the shared one. Older workers leave it out.
   */
  claudePlan?: ClaudePlan;
}

/** Used: the sign-in stayed with the runner. Not used: why, in plain words, never a token. */
export interface ClaudeRelayFact {
  used: boolean;
  why?: string;
}

/**
 * The most a worker's call to the control function may carry, in bytes: a larger body is refused
 * (413), and a refused result is a lost run. The control function holds every worker route to it,
 * and the worker measures its result against it before it posts (fitResultSteps).
 */
export const WORKER_BODY_MAX_BYTES = 100_000;
/** The share of WORKER_BODY_MAX_BYTES past which a result goes without its steps. */
export const RESULT_STEPS_SHARE = 0.9;

/**
 * The result as the worker posts it: whole, or, when with its steps it would be over
 * RESULT_STEPS_SHARE of WORKER_BODY_MAX_BYTES, without them and saying how many it left out
 * (`stepsCut`). The steps never cost a run its result; whatever else is in it goes as it is.
 */
export function fitResultSteps(result: RunResult): RunResult {
  if (result.steps === undefined) return result;
  const bytes = new TextEncoder().encode(JSON.stringify(result)).length;
  if (bytes <= WORKER_BODY_MAX_BYTES * RESULT_STEPS_SHARE) return result;
  const { steps, ...rest } = result;
  return { ...rest, stepsCut: (result.stepsCut ?? 0) + steps.length };
}

export const RUN_STATUSES: readonly RunStatus[] = [
  "pr_opened",
  "no_changes",
  "planned",
  "blocked",
  "failed",
  "timed_out",
];
