/**
 * Development and Feature detail: Autopilot's features across the repositories, every open
 * pull request, the team's tickets and recent commits. Browser-safe: types only.
 */
import type { PendingAsk } from "../ask";
import type { ClaudeEffort, ClaudeModel } from "../claude";
import type { ActAsWhy, OpenedAs } from "../github-person";
import type { UsageTotal } from "../usage";
import type { PullFindings, RequestedFindings } from "../review-findings";
import type { ConflictWord, HeldWord, RepoKey, Status } from "../web";
import type { ViewWord } from "./team";
import type { PullSecurityCheck } from "./security";

/** How a pull request's checks stand: GitHub's check runs and commit statuses together. */
export type CheckState = "passed" | "failed" | "running" | "none";

/** What its reviews say. "waiting": a review was asked for and has not come. */
export type ReviewState = "approved" | "changes" | "waiting" | "none";

/** Who gave the review a row shows: Codex, through Autopilot, or a person on GitHub. */
export type Reviewer = "codex" | "person";

/** Where one repository's share of a feature stands. */
export type PartStage =
  /** The ticket waits for its run. */
  | "queued"
  /** The ticket waits for the tickets Linear has as blocking it to merge. */
  | "held"
  /** Its run is going. */
  | "implementing"
  /** Another part of the plan comes first. */
  | "waiting"
  /** Its run stopped without a pull request: a person decides what next. */
  | "stopped"
  /** Its run ended without a pull request, or it has none any more. */
  | "no_pull"
  /** Its pull request is open, and GitHub could not be asked about its checks. */
  | "open"
  | "checks_running"
  | "checks_failed"
  /** Claude is fixing its merge conflicts. */
  | "fixing_conflicts"
  /** Its conflicts are fixed, and Autopilot merges it once the fix's checks pass. */
  | "merging"
  /** A review asked for changes. */
  | "changes_asked"
  | "ready_to_merge"
  | "merged"
  /** Its pull request was closed without merging. */
  | "closed";

export interface FeaturePull {
  /** owner/name */
  repo: string;
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
}

export interface FeaturePart {
  repo: RepoKey;
  stage: PartStage;
  pull: FeaturePull | null;
  /**
   * Its pull request was merged by Autopilot itself (Settings, Runs' "Merge automatically"), with
   * nobody pressing Merge: in whose name (a GitHub login; null for the App's own account) and when.
   * Left out for any other merge, and by an older API.
   */
  autoMerged?: AutoMerged;
}

/** A merge Autopilot made by itself, by Settings, Runs' "Merge automatically". */
export interface AutoMerged {
  /** The GitHub login it went out in the name of; null: the App's own account. */
  as: string | null;
  /** ISO 8601 */
  at: string;
}

/**
 * "Merge automatically" (Settings, Runs) for one ticket ready to merge, while the switch is on:
 * whether Autopilot merges it by itself at its next look, or what holds it. A person can always
 * press Merge as before.
 */
export interface AutoMergeLine {
  /** Why Autopilot does not merge it by itself now, in a sentence. Null: it merges it at its next look. */
  waits: string | null;
  /** The pull request that holds it, as "web #48", when the ticket has more than one. Null otherwise. */
  on: string | null;
  /** In whose name it merges: the GitHub login of the person the run is for; null for the App's own account, or nobody. */
  as: string | null;
}

/**
 * The one next action on a feature. "watch" opens the live run; the others open the feature,
 * where "open" shows why it stopped.
 */
export type NextKind = "merge" | "answer" | "watch" | "open" | "wait" | "done";

/** One row of the Features tab: one of Autopilot's tickets. */
export interface FeatureRow {
  key: string;
  title: string;
  /** The ticket in Linear. */
  url: string;
  status: Status;
  /** One per repository, in the plan's order: the order its pull requests are merged in. */
  parts: FeaturePart[];
  next: { kind: NextKind; label: string };
  /** ISO 8601 */
  updatedAt: string;
  /** A fix of merge conflicts in one of its pull requests, while that is its word. Left out when there is none. */
  conflicts?: ConflictWord;
  /** Held: blocked in Linear by tickets not merged yet, so no run starts. Left out when it is not. */
  held?: HeldWord;
  /** The person reviews it: it is not theirs (docs/how-it-works.md, "Reviewers"). Left out otherwise. */
  reviewing?: true;
}

/** GET /api/development/features */
export interface FeaturesPage {
  /** The tickets that carry the label, the most recently changed first. */
  features: FeatureRow[];
  /** ISO 8601 */
  generatedAt: string;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
}

/** One row of the Pull requests tab: Autopilot's and people's alike. */
export interface OpenPullRow {
  repo: RepoKey;
  /** owner/name */
  fullName: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  /** "agent": opened by Autopilot. `you`: opened by the person who is signed in. */
  author: { kind: "agent" | "person"; login: string | null; you: boolean };
  /** The ticket its branch or title names. */
  ticketKey: string | null;
  checks: CheckState;
  /** The checks are GitHub's last answer, from before: it did not answer just now. Not fully known. */
  checksStale: boolean;
  review: ReviewState;
  reviewBy: Reviewer | null;
  /** ISO 8601 */
  openedAt: string;
  /** The head commit. A merge names it, so a pull request that moved since is not merged blind. */
  headSha: string;
  /**
   * Why GitHub's merge rules would not let it merge now, in a few words, read only where Merge
   * would be offered: the row says this in Merge's place. Left out when nothing is in the way, when
   * it was not read, and by an older API.
   */
  githubBlocks?: string;
  /** How it is merged where the repository allows no merge commits. Left out for a merge commit. */
  method?: "squash" | "rebase";
  /** The person is asked to review it, or reviewed it, and its ticket is not theirs. Left out otherwise. */
  reviewing?: true;
}

/** One thing GitHub's merge rules need of a pull request, and whether it is met. */
export interface GitHubNeed {
  /** What it is about. */
  kind: "queue" | "changes" | "approvals" | "code_owners" | "checks" | "behind" | "conversations" | "method" | "other";
  /** "unknown": GitHub did not say, and it holds nothing back. */
  state: "met" | "missing" | "unknown";
  /** In a few words, with who it waits on: "Waiting on a review from sample-teammate". */
  text: string;
}

/** What GitHub's merge rules need of one open pull request, as GitHub has it now. */
export interface GitHubNeeds {
  /**
   * "none": the branch has no merge rules on GitHub, and the list is empty. "unknown": GitHub did
   * not say what they are just now; they hold nothing back.
   */
  rules: "some" | "none" | "unknown";
  /** In the order they hold a merge back, the first first. */
  needs: GitHubNeed[];
  /** Why GitHub would not allow the merge now, in a sentence; null when it would, or that is not known. */
  blocks: string | null;
  /** How Autopilot merges it: with a merge commit, or as GitHub allows where it allows none. */
  method: "merge" | "squash" | "rebase";
}

/** GET /api/development/pulls */
export interface PullsPage {
  /** The most recently changed first. */
  pulls: OpenPullRow[];
  /** Repositories whose pull requests have never been read: their rows are missing. */
  unread: RepoKey[];
  /** Repositories GitHub did not answer for just now: their rows are its last answer, from `at`. */
  stale: StaleRepo[];
  /** More are open than were read. */
  more: boolean;
  /** Whether Codex can be asked to review a pull request from here. */
  canReview: boolean;
  /** ISO 8601: the oldest answer behind the page. */
  generatedAt: string;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
}

/** A repository shown from GitHub's last answer, as it did not answer just now. */
export interface StaleRepo {
  repo: RepoKey;
  /** ISO 8601: when that answer came. */
  at: string;
}

/** One row of the Tickets tab: one of the team's open tickets. */
export interface TeamTicketRow {
  key: string;
  title: string;
  url: string;
  /** Linear's name for its state, such as "In Progress". */
  state: string;
  /** The repository its title names. */
  repo: RepoKey | null;
  /** It carries the autopilot label. */
  labelled: boolean;
  /** ISO 8601 */
  updatedAt: string;
  /** The person reviews it: it is not theirs. Left out otherwise. */
  reviewing?: true;
}

/** GET /api/development/tickets */
export interface TicketsPage {
  tickets: TeamTicketRow[];
  /** The team has more open tickets than were read. */
  more: boolean;
  /** ISO 8601. When Linear listed them: older than now when it could not list them again. */
  generatedAt: string;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
}

export interface CommitRow {
  repo: RepoKey;
  sha: string;
  /** The first line of its message. */
  title: string;
  /** A GitHub login when GitHub knows the account, else the name in the commit. */
  author: string | null;
  url: string;
  /** ISO 8601 */
  at: string;
  ticketKey: string | null;
}

/** GET /api/development/commits: the newest on each repository's default branch. */
export interface CommitsPage {
  /** Newest first. */
  commits: CommitRow[];
  /** Repositories whose commits have never been read. */
  unread: RepoKey[];
  /** Repositories GitHub did not answer for just now: their commits are its last answer. */
  stale: StaleRepo[];
  /** ISO 8601: the oldest answer behind the page. */
  generatedAt: string;
}

/** A pull request as Feature detail shows it. */
export interface FeaturePullDetail extends FeaturePull {
  title: string;
  draft: boolean;
  branch: string;
  /** The head commit, which a merge names. */
  headSha: string;
  /** Null when GitHub did not say. */
  files: number | null;
  additions: number | null;
  deletions: number | null;
  /** False when it conflicts with its base. Null while GitHub works it out. */
  mergeable: boolean | null;
}

/** One check of a pull request, as GitHub names it. */
export interface CheckLine {
  name: string;
  state: CheckState;
  url: string | null;
}

/** Codex's word on a pull request. */
export interface CodexVerdict {
  verdict: "approve" | "request_changes" | "none" | "did_not_run";
  /** The review's text, or why it did not run. Plain text, cut short. */
  text: string | null;
  /** ISO 8601. Null when it is the one written into the pull request when it was opened. */
  at: string | null;
  /**
   * The commit Codex read. Left out when it is not known: a verdict left before Autopilot kept
   * it (2026-12-11), or the one written into the pull request when it was opened.
   */
  sha?: string;
}

/** One repository's row on Feature detail, and what its pull request shows before a merge. */
export interface FeatureRepoRow extends FeaturePart {
  /**
   * The repository's title prefix, as Settings, Repositories has it: "[API]". Left out when the
   * repository has none, and by an older API.
   */
  prefix?: string;
  pull: FeaturePullDetail | null;
  /**
   * The ticket's earlier pull requests in this repository, oldest first: each was merged or
   * closed, and the ticket was sent again on a new branch. Empty or left out when there are none.
   */
  earlier?: FeaturePull[];
  checks: CheckState | null;
  /** The checks are GitHub's last answer, from before: it did not answer just now. Not fully known. */
  checksStale: boolean;
  /** "2 of 3 passed". */
  checksNote: string | null;
  review: ReviewState | null;
  reviewBy: Reviewer | null;
  /** How the repository deploys, as its files say: "deploy.yml". Null when not known. */
  deploy: string | null;
  /**
   * What GitHub's merge rules need of its pull request while it is open. Left out for one that is
   * not open, where they were not read, and by an older API.
   */
  github?: GitHubNeeds;
  /**
   * Whose name its pull request carries on GitHub, when it is one of Autopilot's own: the person
   * whose run opened it, or Autopilot's own account. Left out for one Autopilot did not open, and by
   * an older API.
   */
  openedAs?: OpenedAs;
  /**
   * Update branch is offered: its pull request is open, behind its base branch where GitHub needs
   * it up to date, does not conflict, is Autopilot's own, and the base is merged into it in the
   * name of the person reading the page. It names the head commit the row shows. Left out when not.
   */
  update?: true;
  evidence: {
    /** The checks below are GitHub's last answer, from before: it did not answer just now. */
    checksStale: boolean;
    /** What the agent says it changed: the pull request's summary. */
    summary: string | null;
    /** What the agent says it ran, in its own words. */
    ran: string | null;
    /** GitHub's checks, each with its state. */
    checks: CheckLine[];
    /** Before and after pictures, only when the pull request carries them. */
    screens: { label: string; url: string }[];
    codex: CodexVerdict | null;
    /**
     * The run's code review by role, with every finding and what became of it (core's
     * review-findings.ts). Null or left out when no run kept one for this pull request.
     */
    findings?: PullFindings | null;
    /** What the plan leaves to people. */
    notDone: string[];
  } | null;
}

export interface ThreadEntry {
  id: string;
  /**
   * "review": a review of one of its pull requests, made in Autopilot or on GitHub alike. "merged":
   * Autopilot merged one of them by itself (Settings, Runs' "Merge automatically").
   */
  kind: "question" | "answer" | "changes" | "plan" | "comment" | "retry" | "review" | "start_over" | "merged";
  /** "Claude" for the agent's questions and plans, else a person's name or login. */
  who: { kind: "agent" | "person"; name: string; avatarUrl: string | null };
  /** Plain text. */
  text: string;
  /** A question entry's questions, one each. */
  items: string[];
  /** ISO 8601 */
  at: string;
  /** A review entry's word, the pull request and the commit it was given on. Left out for other entries. */
  review?: {
    state: "approved" | "changes" | "commented" | "dismissed";
    /** owner/name */
    repo: string;
    number: number;
    /** The first 12 characters of the commit. Null when GitHub did not say. */
    commit: string | null;
    url: string | null;
  };
  /** A "merged" entry's pull request, and in whose name it went out (null: the App's own account). Left out for other entries. */
  merged?: { repo: string; number: number; as: string | null };
}

/** One run on the ticket, as Autopilot's notes tell it. */
export interface FeatureRun {
  runId: string;
  kind: "plan" | "code";
  repo: RepoKey | null;
  /**
   * The part of the plan it worked, counted from 1, when it was started as one of several: its
   * repository is then the plan's own. Left out for a run of the whole ticket, whose repository
   * is read from the ticket's title as it is now.
   */
  part?: number;
  /** ISO 8601 */
  startedAt: string | null;
  /** ISO 8601. Null while it runs. */
  endedAt: string | null;
  outcome: "running" | "pull_request" | "no_changes" | "stopped" | "timed_out" | "failed" | "planned";
  /** Why it stopped, in a sentence, when the outcome alone does not say: its pull request was merged on GitHub. Left out otherwise. */
  why?: string;
  /** What its Claude Code used, as its end note records it (usage.ts). Null or left out when it records nothing. */
  usage?: UsageTotal | null;
}

/**
 * A pull request that is still open while the run that was adding to it stopped or failed: it may
 * be merged as it stands. What the merge confirm says of it.
 */
export interface StoppedOnPull {
  /** owner/name and number of the pull request. */
  repo: string;
  number: number;
  /** What the run was asked to do, in a few words: "make the changes asked for". */
  asked: string;
  /**
   * Whether the branch moved while that run worked: it pushed something before it stopped. Null
   * when that cannot be told (a run from before Autopilot noted where the branch stood).
   */
  pushed: boolean | null;
}

/** GET /api/features/:key */
export interface FeatureDetail {
  key: string;
  title: string;
  url: string;
  status: Status;
  /** Linear's name for the ticket's state. */
  state: string | null;
  /** A fix of merge conflicts in one of its pull requests, while that is its word. Left out when there is none. */
  conflicts?: ConflictWord;
  /** Held: blocked in Linear by tickets not merged yet, so no run starts. Left out when it is not. */
  held?: HeldWord;
  /**
   * Linear has the ticket as Done while one of its pull requests is still open, and the merge
   * gate lets the open ones be merged here. Linear marks a ticket Done when its first pull
   * request merges. When the gate refuses, its reason is the page's to show instead: `stopped`
   * or `can.mergeWait`.
   */
  doneEarly: boolean;
  /**
   * Linear gave fewer of the ticket's comments than it has. What is past them is not seen here,
   * Claude's questions among them, and nothing may be posted from here: answer in Linear.
   */
  longThread: boolean;
  repos: FeatureRepoRow[];
  thread: ThreadEntry[];
  /** Newest first. */
  runs: FeatureRun[];
  /** What Claude asked when its run stopped to ask. Empty when nothing waits for an answer. */
  questions: string[];
  /** Why the feature stopped, when it stopped for another reason than questions. */
  stopped: string | null;
  /**
   * What the run said when it stopped, in the worker's own words: Claude Code's reason, or why
   * the run could not finish. Null when it said nothing, and while questions wait: those show.
   * Left out by an older API.
   */
  account?: string | null;
  /**
   * The question or plan the ticket's last run waits on, as its run page shows it: while the run
   * goes, or once it left the ask for later. The page takes the answer there and then, and it goes
   * to that session. Null when it waits on none. Left out by an older API.
   */
  pending?: PendingAsk | null;
  /**
   * The fix, explained: where Claude's explanation of each of the ticket's pull requests stands,
   * read with the page. Reading the page is also what starts one for a pull request that has none
   * (see FeatureExplanations). Null when the bucket could not be read; left out by an older API.
   */
  explanations?: FeatureExplanations | null;
  /**
   * The ticket's last run was adding to a pull request that is still open, and it stopped or
   * failed: the page offers Merge all the same, and its confirm says so. Null or left out otherwise.
   */
  afterStop?: StoppedOnPull | null;
  /**
   * Settings, Runs' "Merge automatically", while it is on and the page offers Merge feature: whether
   * Autopilot merges the ticket by itself, or what holds it. Left out while the switch is off, when
   * nothing is offered to merge, and by an older API.
   */
  autoMerge?: AutoMergeLine;
  can: {
    /**
     * Every open pull request of the feature, in the plan's order, with the head commit each was read
     * at: what a merge must name. Empty unless every one of them may be merged now.
     */
    merge: MergeRequest[];
    /** Why the open pull requests cannot be merged yet. Null when they can, or there are none. */
    mergeWait: string | null;
    answer: boolean;
    requestChanges: boolean;
    /**
     * The ticket stopped, and may be started again from here, with words for Claude or without:
     * the label is taken off and put back, as a person would do it in Linear. Left out by an
     * older API.
     */
    retry?: boolean;
    /** The ticket stopped, and may be taken off Autopilot from here: its label comes off. Left out by an older API. */
    drop?: boolean;
    /**
     * The ticket stopped, and may be started over from here: its next run begins from the ticket
     * as it is now, on a new branch, and is handed nothing from the runs before. Offered with
     * questions waiting too. Left out by an older API.
     */
    startOver?: boolean;
    /**
     * Why Start over is not offered on a ticket that stopped: one of its pull requests is open.
     * The page shows it where the button would be. Null or left out otherwise.
     */
    startOverWait?: string | null;
    /**
     * Merge goes out in the name of the person who presses it. Set when Autopilot does not hold the
     * reader's GitHub permission now: Merge is not offered to them, and the page says "Sign in again
     * to merge" in its place. Left out when it does, on an install that keeps no one's permission
     * (it merges in its own name there), and by an older API.
     */
    asYou?: Exclude<ActAsWhy, "no_access">;
  };
  /** ISO 8601: when each source behind the page was read, the oldest where several are. */
  ages: {
    /** The ticket, its notes and comments: the thread and the runs. */
    linear: string;
    /** The pull requests and their checks. Null when there are none. */
    github: string | null;
    /** Repo readiness, which says how each repository deploys. Null when not known. */
    readiness: string | null;
  };
  /** ISO 8601: the oldest of them. */
  generatedAt: string;
  /**
   * The caller reviews the ticket and it is not theirs: they read all of it, and steering (merge,
   * answers, the plan, stop, drop, try again) is its person's. `can` is then empty. Left out otherwise.
   */
  viewer?: "reviewer";
}

/**
 * GET /api/features/:key/files: what each of the ticket's pull requests changes, file by file,
 * as GitHub's Files changed tab shows it. The pull requests are the ones Feature detail's rows
 * show, in the same order.
 */
export interface FeatureFiles {
  key: string;
  title: string;
  pulls: PullFiles[];
  /** ISO 8601 */
  generatedAt: string;
}

/** One pull request's changes. A head commit's changes never change, so they are read once each. */
export interface PullFiles {
  repo: RepoKey;
  /** owner/name, number, address and state, as on Feature detail's row. */
  pull: FeaturePull;
  /** The head commit the changes are of. */
  headSha: string;
  /** As GitHub counts them for the whole pull request. Null when it did not say. */
  files: number | null;
  additions: number | null;
  deletions: number | null;
  /**
   * Each file it changes, in GitHub's order. Null when GitHub would not give the diff at all: it
   * refuses one too large for it, and then only the counts above are known.
   */
  changed: DiffFile[] | null;
  /**
   * Some of the changes are not shown here: too large for one answer, or for GitHub. The files
   * without lines say which; the whole pull request is on GitHub.
   */
  tooLarge: boolean;
}

/** One file a pull request changes, as its diff says. */
export interface DiffFile {
  /** Where the file is after the change; for a file deleted, where it was. */
  path: string;
  /** Where a file renamed or copied was before. Null otherwise. */
  from: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  /** A binary file: Git says only that it differs. */
  binary: boolean;
  /**
   * Its changes, hunk by hunk. Empty for a file whose content did not change, such as a rename
   * alone, and for a binary file. Null when they are too large to show here.
   */
  hunks: DiffHunk[] | null;
}

/** One hunk of a unified diff. */
export interface DiffHunk {
  /** Its header as Git writes it, such as "@@ -10,6 +10,8 @@ func main() {". */
  header: string;
  /** The first line's number before and after the change. */
  oldStart: number;
  newStart: number;
  /**
   * Its lines, each with the diff's own mark first: " " unchanged, "-" removed, "+" added, "\"
   * for Git's note that a file has no newline at its end.
   */
  lines: string[];
}

/**
 * How long each part of Claude's explanation of a fix may be, in characters, and how many lines
 * it may have. The server cuts a text that is longer and drops the lines past a count.
 */
export const EXPLAIN_LIMITS = {
  /** In one line. */
  summary: 300,
  /** Before. */
  problem: 600,
  /** What it does now: up to this many lines. */
  now: 5,
  nowItem: 240,
  /** How it flows: a few short lines in all. */
  flow: 600,
  /** How it works: older explanations only. */
  fix: 1_500,
  /** One line for each file the pull request changes, up to this many. */
  files: 60,
  note: 240,
  /** Check before merging. Older explanations had up to four: those are shown as they are. */
  check: 3,
  checkItem: 240,
} as const;

/**
 * How short Claude is asked to write each part, in words and lines. An answer past one of them
 * is sent back once to be shortened; one that is still long is kept, and shown (see
 * apps/worker/src/explained.ts).
 */
export const EXPLAIN_WORDS = {
  summary: 25,
  /** Sentences. */
  problem: 2,
  nowMin: 3,
  nowItem: 20,
  /** Lines, and characters in a line. */
  flowLines: 4,
  flowLine: 120,
  checkItem: 25,
  note: 15,
} as const;

/**
 * The fix, explained: Claude's explanation of how each of the ticket's pull requests does what the
 * ticket asks, to read before the diff. The pull requests are the ones Feature detail's rows show,
 * in the same order. Served with the ticket's page (FeatureDetail.explanations), and alone by
 * GET /api/features/:key/explanations, which starts nothing.
 *
 * A coding run writes the explanation of its own pull request, just before it opens it or adds to
 * it (RunExplained). For any other open or merged pull request with nothing kept, the ticket
 * page's read starts one, once: the answer says it is being written. A person asks again with
 * POST and an ExplainRequest.
 */
export interface FeatureExplanations {
  key: string;
  pulls: PullExplanation[];
  /** False when the server has nowhere to keep explanations: none can be asked for. */
  canExplain: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

/** Where the explanation of one pull request stands. POST answers this too, for the one it started. */
export interface PullExplanation {
  repo: RepoKey;
  /** owner/name, number, address and state, as on Feature detail's row. */
  pull: FeaturePull;
  /** The pull request's head commit now. An explanation of another commit is out of date. */
  headSha: string;
  /**
   * `none`: never asked for. `explaining`: Claude is at it. `ready`: the last one asked for is
   * written. `failed`: the last one asked for was not, and `error` says why.
   */
  state: "none" | "explaining" | "ready" | "failed";
  /** The last explanation written. It is kept while another is asked for, and when that one fails. */
  explanation: FixExplanation | null;
  /** Why the last one asked for was not written, in a few plain words. Null unless `failed`. */
  error: string | null;
  /** ISO 8601: when the last one was asked for. Null when none was. */
  startedAt: string | null;
  /**
   * Why none is being written yet, in a few plain words, for a pull request whose explanation
   * starts by itself: Autopilot is paused, every agent slot is in use, or it comes after the
   * ticket's others. Left out when nothing waits.
   */
  waits?: string;
  /** ISO 8601: when Autopilot tries once more by itself, after a try that failed. Left out when it will not. */
  retryAt?: string;
  /** The security check of its change (web/security/pull-card.ts). Left out: none to show. */
  security?: PullSecurityCheck;
}

/**
 * What Claude wrote about one pull request: what it does, in plain words for a person who uses
 * the product. Explanations written before 2026-12-11 have `problem`, `fix`, `files` and `check`
 * only, and are shown as they are.
 */
export interface FixExplanation {
  /** The head commit it read. */
  headSha: string;
  /** ISO 8601: when it was written. */
  at: string;
  /** In one line: what the change does, for a person using the product. Not in older ones. */
  summary?: string;
  /** Before: what was wrong or missing, in a sentence or two. */
  problem: string;
  /** What it does now: three to five plain lines about behaviour. Not in older ones. */
  now?: string[];
  /** How it flows: a small picture in plain text, steps joined by arrows. Empty when there is none. Not in older ones. */
  flow?: string;
  /** How it works, in a paragraph: older explanations only. */
  fix?: string;
  /** One line for each file the pull request changes, by its path in the diff, in the order to read them. */
  files: { path: string; note: string }[];
  /** Check before merging: what a reviewer should try by hand. May be empty. */
  check: string[];
}

/** What an explanation says, without the commit and the time the server adds. */
export type FixExplained = Omit<FixExplanation, "headSha" | "at">;

/** POST /api/features/:key/explanations: explain one of the ticket's pull requests. */
export interface ExplainRequest {
  /** owner/name */
  repo: string;
  number: number;
  /**
   * Sent by pages from before the page's read started explanations itself: the answer is where
   * the explanation stands, and nothing starts.
   */
  byItself?: boolean;
  /**
   * A person asks again for a pull request whose explanation is written and current: a new one
   * is written in its place. Without it, such an ask is answered with the one kept.
   */
  again?: boolean;
}

/** What an explain task is handed (GET /runs/input): see apps/api/src/tasks/explain.ts. */
export interface ExplainInput {
  kind: "explain";
  runId: string;
  /** The ticket, as Linear had it when the explanation was asked for. */
  ticket: { key: string; title: string; description: string };
  repo: { key: RepoKey; owner: string; name: string; cloneUrl: string };
  pull: {
    number: number;
    title: string;
    body: string;
    /** The commit to read and explain: the pull request's head. */
    headSha: string;
    /** Its diff, cut at a length the prompt holds. */
    diff: string;
    /** Only the start of the diff is here, or GitHub would not give it at all. */
    diffCut: boolean;
    /** Every file the diff changes. The explanation names no other. Empty when GitHub gave no diff. */
    paths: string[];
  };
  /** Reads that one repository, and writes nothing. */
  github: { token: string; expiresAt: string };
}

/** What an explain task reports when it ends (POST /runs/result). */
export type ExplainOutcome =
  | { status: "ready"; explanation: FixExplained }
  | { status: "failed"; summary: string };

/** The longest a file's name may be in a coding run's own explanation. */
export const RUN_EXPLAINED_PATH_CHARS = 1_000;

/**
 * What a coding run tells the control function about its own pull request, once that is open or
 * added to (POST /runs/explanation): the explanation its session wrote just before the push, or
 * why it wrote none. The files it names are the ones the runner's own git says the pull request
 * changes. See apps/worker/src/steps/explain.ts and apps/api/src/tasks/run-explanation.ts.
 */
export type RunExplained = {
  /** The pull request's number. */
  pull: number;
  /** The commit the run pushed: what the explanation is of. */
  headSha: string;
} & ExplainOutcome;

/** POST /api/pulls/merge, and each pull request of a feature's merge. */
export interface MergeRequest {
  /** owner/name */
  repo: string;
  number: number;
  /** The head commit the person saw. GitHub refuses the merge if the branch moved since. */
  sha: string;
  /**
   * No checks ran on it, and the page said so before the merge was asked. The server merges a
   * pull request without checks only with this, and only in a repository whose workflows do not
   * run on pushes or pull requests. In Feature detail's list, set where the page must say it.
   */
  noChecks?: boolean;
  /**
   * The names of the checks that failed on it, which the page showed before the merge was
   * asked: for showing only. In Feature detail's list, set where the page must say it.
   */
  failedChecks?: string[];
  /**
   * Those same failed checks by what tells each apart (CheckEntry's id), set beside the names:
   * the merge goes past them. The server merges past failed checks only with these, only when
   * each check that failed is one of them, and only once nothing is still running. Two checks
   * may share a name, and one run again is a new check, so a name alone allows nothing.
   */
  failedCheckIds?: string[];
  /**
   * In Feature detail's list, how it is merged where the repository allows no merge commits: for
   * the confirm to say. The server decides it again at the merge. Left out for a merge commit.
   */
  method?: "squash" | "rebase";
}

/** POST /api/pulls/merge answers this. A merge GitHub refused says why, in a few words. */
export type MergeResult = { merged: true; sha: string } | { merged: false; reason: string };

/** POST /api/features/:key/merge: every open pull request of the feature, in the plan's order. */
export interface FeatureMergeRequest {
  pulls: MergeRequest[];
  /**
   * What fixes the conflicts, should one of them conflict with its base branch (screens/
   * conflicts.ts). Left out: CONFLICTS_CLAUDE, Sonnet 5.6 at high effort.
   */
  model?: ClaudeModel;
  effort?: ClaudeEffort;
}

export interface FeatureMergeResult {
  /** What was merged, in order. */
  merged: { repo: string; number: number }[];
  /**
   * The one that stopped the merge, and why in a few words. `conflict`: it conflicts with its
   * base branch, and no fix was started for it; left out otherwise, and by an older API.
   */
  failed: { repo: string; number: number; reason: string; conflict?: boolean } | null;
  /** The others that were not merged: they were not tried. */
  untried: { repo: string; number: number }[];
  /**
   * Why nothing was tried: the ticket does not wait on a merge, or a part of its plan does not
   * allow one. Null when the merge was tried.
   */
  refused: string | null;
  /**
   * The pull requests that conflict with their base branch, whose conflicts Autopilot is now
   * fixing: it merges them, and those not tried, by itself once they are fixed and the checks of
   * the fix allow it (GET /api/features/:key/conflicts says how it goes). Left out when none
   * conflicts, and by an older API.
   */
  fixing?: { repo: string; number: number }[];
}

/**
 * POST /api/features/:key/update-branch: the base branch merged into one of the ticket's open
 * pull requests, in the name of the person who presses, only while its head is still `sha`, the
 * commit the page showed. Its checks then run again on the new commit.
 */
export interface UpdateBranchRequest {
  /** owner/name */
  repo: string;
  number: number;
  sha: string;
}

/** What Update branch did: `updated`, or not and why, in a sentence either way. */
export interface UpdateBranchResult {
  updated: boolean;
  said: string;
}

/** POST /api/features/:key/answer and /request-changes */
export interface ThreadPost {
  text: string;
  /**
   * The page's key for the post, 8 to 64 letters, digits, dashes or underscores. Sent again with
   * the same key, nothing is written twice.
   */
  key: string;
  /**
   * Request changes only: the code review's open findings the person ticked, by pull request and
   * id. The server writes their text from its own record of the review, the worst that fit first
   * (fitRequested); `text` may then be empty. Left out when none is ticked.
   */
  findings?: RequestedFindings[];
}

export interface ThreadPostResult {
  ok: true;
  /** Autopilot was started again on the ticket. */
  restarted: boolean;
  /**
   * Sent before, and Autopilot may still be starting on it: nothing was done again. Set only
   * then, with `restarted` false.
   */
  starting?: boolean;
  /** Request changes: how many ticked findings did not fit and were not sent. Left out when all were. */
  left?: number;
}

/** How long a thread post may be. The server refuses a longer one. */
export const THREAD_POST_MAX = 4_000;
