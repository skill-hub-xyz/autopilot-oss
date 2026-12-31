import { HttpError, requestJson, type FetchLike } from "./http";

/**
 * What the web app's Development, Feature detail and Home read of GitHub's pull requests,
 * checks and commits, and the merge a person asks for there.
 *
 * Every call carries a token made for its repository and for its kind of call alone: pull
 * requests are read with one that reads pull requests, checks and commit statuses with one
 * that reads those, commits with one that reads contents. A merge brings a token of its own,
 * made for that merge. None of them can touch Actions or settings.
 */

const API = "https://api.github.com";
const HEADERS = { accept: "application/vnd.github+json", "user-agent": "autopilot-control" };

/** The kinds of token the reads take: as the control function's kept tokens name them. */
export type TokenKind = "pulls" | "checks" | "read" | "gates";

/** Gives a token for one kind of call to the repository a reader is for. */
export type RepoTokens = (kind: TokenKind) => Promise<string>;

/** GitHub's word for a set of checks, cut to four. */
export type ChecksWord = "passed" | "failed" | "running" | "none";

export interface PullAuthor {
  /** Without "[bot]". */
  login: string;
  bot: boolean;
}

export interface PullReview {
  author: PullAuthor | null;
  state: "approved" | "changes" | "commented" | "dismissed" | "pending";
  /** The commit it was given on. Left out when GitHub did not say. */
  sha?: string;
  /** ISO 8601: when it was given. Left out when GitHub did not say. */
  at?: string;
}

/** Someone asked to review a pull request and not reviewed yet: a person by login, or a team by its slug and name. */
export interface PullAsked {
  kind: "person" | "team";
  /** A person's login; a team's slug, as GitHub's API names it. */
  login: string;
  /** What a page calls them: the login, or the team's name. */
  name: string;
}

/** One review of a pull request, as its thread shows it: the newest last. */
export interface PullReviewEntry {
  author: PullAuthor | null;
  state: "approved" | "changes" | "commented" | "dismissed";
  /** What the reviewer wrote with it. Empty when nothing. */
  body: string;
  /** The commit it was given on. Null when GitHub did not say. */
  sha: string | null;
  /** ISO 8601 */
  at: string;
  url: string | null;
}

export interface PullComment {
  author: PullAuthor | null;
  body: string;
  /** ISO 8601 */
  at: string;
  url: string | null;
}

/** A pull request as a list gives it: without its checks, which take a token of their own. */
export interface ListedPull {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: PullAuthor | null;
  branch: string;
  /** The branch it merges into. Left out when GitHub did not say. */
  base?: string;
  headSha: string;
  /** ISO 8601 */
  createdAt: string;
  updatedAt: string;
  /** What its author wrote at its top. Autopilot's own say what was done and what was not. */
  body: string;
  /** The newest review of each reviewer. */
  reviews: PullReview[];
  /**
   * Whether `reviews` holds every reviewer's newest review: GitHub had no more than were read.
   * Left out by a reader that does not say.
   */
  reviewsWhole?: boolean;
  /** How many reviews were asked for and not given yet. */
  reviewsAsked: number;
  /**
   * Who is asked to review it and has not yet: people and teams, the first 20. Left out when GitHub
   * did not say who (a reader that only counts them).
   */
  asked?: PullAsked[];
  /** The newest comments, oldest first. */
  comments: PullComment[];
}

/** One pull request in full, still without its checks. */
export interface PullInfo extends ListedPull {
  state: "open" | "merged" | "closed";
  /** ISO 8601 */
  mergedAt: string | null;
  closedAt: string | null;
  mergedBy: string | null;
  /** Null while GitHub has not worked it out. */
  mergeable: boolean | null;
  files: number | null;
  additions: number | null;
  deletions: number | null;
  /** Its reviews, the newest 30, oldest first: each review as given. Left out when GitHub did not say. */
  history?: PullReviewEntry[];
  /** Whether `history` holds every review given: GitHub had no more than were read. Left out with `history`. */
  historyWhole?: boolean;
}

export interface CheckEntry {
  /**
   * What tells this check apart from every other, its name aside: GitHub's own id of the check
   * run ("run:<id>") or of the commit status ("status:<id>"). Two workflows may each have a job
   * of the same name, and a check run again is a new one. Left out when GitHub gave no id.
   */
  id?: string;
  name: string;
  state: ChecksWord;
  url: string | null;
  /**
   * The GitHub App that reported it, by GitHub's id for the App: a check run's. A rule may require a
   * check of one App alone. Left out for a commit status, and when GitHub gave none.
   */
  app?: number;
}

/** Every check run and commit status on one commit. */
export interface CheckSet {
  /** "failed" when any failed, else "running" when any has not finished, else "passed" when any ran, else "none". */
  word: ChecksWord;
  list: CheckEntry[];
  /** False when GitHub has more than it gave: then the word cannot be relied on for a merge. */
  complete: boolean;
}

/**
 * GitHub Actions' check suites on one commit: one for each of its workflow runs. A suite is
 * completed only once every job of its run is, including jobs not queued yet: a check run that
 * passed before the next job of its workflow was queued does not complete it.
 */
export interface SuiteSet {
  /** How many have not finished. */
  running: number;
  /** How many finished without passing. */
  failed: number;
  /** False when GitHub has more suites on the commit than it gave. */
  complete: boolean;
}

/** An open pull request with its checks. */
export interface OpenPull extends ListedPull {
  checks: ChecksWord;
}

/** One pull request in full, with its checks. */
export interface PullDetail extends PullInfo {
  checks: ChecksWord;
  checkList: CheckEntry[];
  checksComplete: boolean;
}

export interface CommitEntry {
  sha: string;
  /** The first line of the message. */
  title: string;
  /** The GitHub login when GitHub knows the account, else the name the commit carries. */
  author: string | null;
  /** ISO 8601 */
  at: string;
  url: string;
}

export type MergeOutcome =
  | { merged: true; sha: string }
  | {
      merged: false;
      /**
       * "moved": the branch has a newer head than the one named. "not_mergeable": it conflicts,
       * or a rule of the repository stops it. "refused": GitHub said no for another reason.
       */
      why: "moved" | "not_mergeable" | "not_found" | "refused";
      /** GitHub's own words, cut short. */
      message: string;
    };

/** How a pull request is merged: as GitHub's merge call names it. */
export type MergeMethod = "merge" | "squash" | "rebase";

/** GitHub's own word on whether a pull request may merge now (`mergeStateStatus`). */
export type MergeState = "behind" | "blocked" | "clean" | "dirty" | "unstable" | "has_hooks" | "unknown";

/** A person's newest review that says yes or no (`latestOpinionatedReviews`). */
export interface GateReview {
  author: PullAuthor | null;
  state: "approved" | "changes" | "dismissed" | "commented";
  /** The commit it was given on. Null when GitHub did not say. */
  sha: string | null;
}

/** Someone asked to review and not reviewed yet: a person by login, or a team by name. */
export interface AskedReviewer {
  kind: "person" | "team";
  name: string;
  /** Asked because the code owners file names them. */
  codeOwner: boolean;
}

/** One check on the head commit, as GitHub's rollup has it, and whether the branch requires it. */
export interface GateCheck {
  /** A check run's id as CheckEntry keeps it ("run:<id>"), where its App is found. Left out for a commit status. */
  id?: string;
  name: string;
  state: ChecksWord;
  required: boolean;
}

/**
 * What GitHub says of one pull request that its merge rules look at, read in one question. Each
 * part GitHub refused or left out is null: that part is not known, and the others stand.
 */
export interface PullGates {
  /** The head commit the answer is of. Null when not known. */
  headSha: string | null;
  mergeState: MergeState | null;
  /**
   * GitHub's word on the reviews: null when the branch needs none. Undefined when not known: a
   * refused answer and "none needed" are told apart.
   */
  reviewDecision?: "approved" | "changes_requested" | "review_required" | null;
  reviews: GateReview[] | null;
  asked: AskedReviewer[] | null;
  /** Conversations on the code not resolved yet. `complete`: every one was read. */
  threads: { unresolved: number; complete: boolean } | null;
  /** The head commit's checks with whether each is required. `complete`: every one was read. */
  checks: { list: GateCheck[]; complete: boolean } | null;
  /** The ways the repository lets a pull request be merged. */
  methods: Record<MergeMethod, boolean> | null;
  /** The base branch merges through GitHub's merge queue. */
  queue: boolean | null;
  /** The parts GitHub refused, by name, with its words: for a note, never for the page. */
  refused: string[];
}

/** The rule of a ruleset that a pull request has to meet, all the rulesets on the branch together. */
export interface PullRequestRule {
  /** Approving reviews needed. */
  approvals: number;
  /** An approval given before the latest push does not count. */
  staleDismissed: boolean;
  /** A code owner has to approve. */
  codeOwners: boolean;
  /** The latest push has to be approved by someone other than who pushed it. */
  lastPush: boolean;
  /** Every conversation on the code has to be resolved. */
  threadsResolved: boolean;
  /** The ways a ruleset lets it be merged. Null when none of them says. */
  methods: MergeMethod[] | null;
}

/** A check a rule requires: by its name, and the App that has to report it where the rule names one (null: any). */
export interface RequiredCheck {
  name: string;
  app: number | null;
}

/** What the active rulesets of one branch require of a merge into it, together. */
export interface BranchRules {
  pull: PullRequestRule | null;
  /** The checks that have to pass, each once. `strict`: the branch has to be up to date with the base first. */
  checks: { required: RequiredCheck[]; strict: boolean } | null;
  /** No merge commits. */
  linear: boolean;
  queue: boolean;
  /** Other rules that may hold a merge back, by their type, which Autopilot does not read further. */
  other: string[];
}

/** What reads a repository's pull requests, checks and commits. GitHubPulls is one; tests pass fakes. */
export interface PullsReader {
  /** The open pull requests, the most recently changed first. `more`: not all were read. */
  openPulls(): Promise<{ pulls: ListedPull[]; more: boolean }>;
  /** Null when the repository has no pull request with that number. */
  pull(number: number): Promise<PullInfo | null>;
  /** Every check run and commit status on a commit. */
  checks(sha: string): Promise<CheckSet>;
  /** GitHub Actions' check suites on a commit: whether its workflow runs have all finished. */
  suites(sha: string): Promise<SuiteSet>;
  /** The newest commits of the default branch. */
  commits(howMany: number): Promise<CommitEntry[]>;
  /** A commit by its sha or the start of it. Null when there is none. */
  commit(sha: string): Promise<CommitEntry | null>;
  /**
   * What GitHub's merge rules look at on one pull request. Null when the repository has no pull
   * request with that number. Left out by a reader that cannot tell: then no rule is known.
   */
  gates?(number: number): Promise<PullGates | null>;
  /**
   * What the active rulesets of a branch require of a merge into it. Null when the repository
   * cannot have rules (a private repository on GitHub Free). Left out by a reader that cannot tell.
   */
  rules?(branch: string): Promise<BranchRules | null>;
}

export interface PullsMerger {
  /** Merges, if the head is still `sha`: with a merge commit unless another way is named. */
  merge(number: number, sha: string, method?: MergeMethod): Promise<MergeOutcome>;
}

/** How many open pull requests are read, the most recently changed first. */
export const OPEN_PULLS = 50;

/** GitHub's largest page. */
const PAGE = 100;

const PULL_FIELDS = `
  number title url isDraft createdAt updatedAt headRefName headRefOid baseRefName body
  author { __typename login }
  reviewRequests(first: 20) {
    totalCount
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug name } } }
  }
  latestReviews(first: 20) { totalCount nodes { state submittedAt author { __typename login } commit { oid } } }
  comments(last: 20) { nodes { author { __typename login } body createdAt url } }`;

const OPEN_QUERY = `query AutopilotOpenPulls($owner: String!, $name: String!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes { ${PULL_FIELDS} }
    }
  }
}`;

const PULL_QUERY = `query AutopilotPull($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${PULL_FIELDS}
      state mergedAt closedAt mergeable changedFiles additions deletions
      mergedBy { login }
      reviews(last: 30) { totalCount nodes { state body submittedAt url author { __typename login } commit { oid } } }
    }
  }
}`;

/**
 * What GitHub's merge rules look at on one pull request, in one question. Each part is asked under
 * a name of its own, the pull request (or the repository) read again for it: a field GitHub
 * refuses to the token then empties that part alone, and not, as a refused field that may not be
 * empty would, the whole pull request with it.
 */
const GATES_QUERY = `query AutopilotGates($owner: String!, $name: String!, $number: Int!) {
  settings: repository(owner: $owner, name: $name) { mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed }
  repository(owner: $owner, name: $name) {
    head: pullRequest(number: $number) { headRefOid }
    verdict: pullRequest(number: $number) { mergeStateStatus }
    decision: pullRequest(number: $number) { reviewDecision }
    queue: pullRequest(number: $number) { isMergeQueueEnabled }
    reviews: pullRequest(number: $number) {
      latestOpinionatedReviews(first: 50) { nodes { state author { __typename login } commit { oid } } }
    }
    asked: pullRequest(number: $number) {
      reviewRequests(first: 50) {
        totalCount
        nodes {
          asCodeOwner
          requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name } }
        }
      }
    }
    threads: pullRequest(number: $number) { reviewThreads(first: 100) { totalCount nodes { isResolved } } }
    checks: pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun { databaseId name status conclusion isRequired(pullRequestNumber: $number) }
                  ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/** The parts of the gates question, by the name each is asked under. */
const GATE_PARTS = ["settings", "head", "verdict", "decision", "queue", "reviews", "asked", "threads", "checks"] as const;
type GatePart = (typeof GATE_PARTS)[number];

type Raw = Record<string, unknown>;

const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const nodes = (value: unknown): Raw[] =>
  isRaw(value) && Array.isArray(value.nodes) ? value.nodes.filter(isRaw) : [];
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isRaw) : []);
const https = (value: unknown): string | null => {
  const url = textOrNull(value);
  return url !== null && url.startsWith("https://") ? url : null;
};
const part = (words: string) => encodeURIComponent(words);
const SHA = /^[0-9a-f]{40}$/i;

function authorOf(value: unknown): PullAuthor | null {
  if (!isRaw(value) || typeof value.login !== "string" || value.login === "") return null;
  const bot = value.__typename === "Bot" || value.login.endsWith("[bot]");
  return { login: value.login.replace(/\[bot\]$/, ""), bot };
}

const REVIEW_STATES: Record<string, PullReview["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

/** The fields a listed pull request and a full one share. Null when it is not a pull request. */
function listedPullOf(raw: Raw): ListedPull | null {
  if (typeof raw.number !== "number" || typeof raw.url !== "string") return null;
  return {
    number: raw.number,
    title: text(raw.title),
    url: raw.url,
    draft: raw.isDraft === true,
    author: authorOf(raw.author),
    branch: text(raw.headRefName),
    ...(text(raw.baseRefName) === "" ? {} : { base: text(raw.baseRefName) }),
    headSha: text(raw.headRefOid),
    createdAt: text(raw.createdAt),
    updatedAt: text(raw.updatedAt),
    body: text(raw.body),
    reviews: nodes(raw.latestReviews).flatMap((review): PullReview[] => {
      const state = REVIEW_STATES[text(review.state)];
      if (!state) return [];
      const sha = isRaw(review.commit) ? text(review.commit.oid) : "";
      const at = text(review.submittedAt);
      return [{ author: authorOf(review.author), state, ...(sha ? { sha } : {}), ...(at ? { at } : {}) }];
    }),
    reviewsWhole: wholeOf(raw.latestReviews),
    reviewsAsked: isRaw(raw.reviewRequests) ? (count(raw.reviewRequests.totalCount) ?? 0) : 0,
    ...askedReviewersOf(raw.reviewRequests),
    comments: nodes(raw.comments).map((comment) => ({
      author: authorOf(comment.author),
      body: text(comment.body),
      at: text(comment.createdAt),
      url: https(comment.url),
    })),
  };
}

/**
 * Who is asked to review, when GitHub said who. A reviewer GitHub would not show (a team the App
 * may not read) is left out, not guessed at.
 */
function askedReviewersOf(raw: unknown): { asked?: PullAsked[] } {
  if (!isRaw(raw) || !Array.isArray(raw.nodes)) return {};
  return {
    asked: nodes(raw).flatMap((request): PullAsked[] => {
      const who = isRaw(request.requestedReviewer) ? request.requestedReviewer : null;
      if (!who) return [];
      if (who.__typename === "Team") {
        const slug = text(who.slug);
        return slug ? [{ kind: "team", login: slug, name: text(who.name) || slug }] : [];
      }
      if (who.__typename !== "User") return [];
      const login = text(who.login);
      return login ? [{ kind: "person", login, name: login }] : [];
    }),
  };
}

const ENTRY_STATES: Record<string, PullReviewEntry["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

/** Whether a list GitHub gave holds every one there is: it said how many, and no more than it gave. */
function wholeOf(raw: unknown): boolean {
  if (!isRaw(raw) || !Array.isArray(raw.nodes)) return false;
  const total = count(raw.totalCount);
  return total !== null && total <= raw.nodes.length;
}

/** Each review given, oldest first. One still pending is nobody's yet. */
function historyOf(raw: unknown): { history?: PullReviewEntry[]; historyWhole?: boolean } {
  if (!isRaw(raw) || !Array.isArray(raw.nodes)) return {};
  return {
    historyWhole: wholeOf(raw),
    history: nodes(raw).flatMap((review): PullReviewEntry[] => {
      const state = ENTRY_STATES[text(review.state)];
      const at = text(review.submittedAt);
      if (!state || !at) return [];
      return [{
        author: authorOf(review.author),
        state,
        body: text(review.body),
        sha: isRaw(review.commit) ? textOrNull(review.commit.oid) : null,
        at,
        url: https(review.url),
      }];
    }),
  };
}

function pullInfoOf(raw: Raw): PullInfo | null {
  const listed = listedPullOf(raw);
  if (!listed) return null;
  return {
    ...listed,
    state: raw.state === "MERGED" ? "merged" : raw.state === "OPEN" ? "open" : "closed",
    mergedAt: textOrNull(raw.mergedAt),
    closedAt: textOrNull(raw.closedAt),
    mergedBy: isRaw(raw.mergedBy) ? textOrNull(raw.mergedBy.login) : null,
    mergeable: raw.mergeable === "MERGEABLE" ? true : raw.mergeable === "CONFLICTING" ? false : null,
    files: count(raw.changedFiles),
    additions: count(raw.additions),
    deletions: count(raw.deletions),
    ...historyOf(raw.reviews),
  };
}

/** Conclusions that count as passed: GitHub draws them green or grey, never red. */
const PASSED = ["success", "neutral", "skipped"];

/** GitHub Actions' app, as a check suite names it. */
const ACTIONS = "github-actions";

function checkRunOf(raw: Raw): CheckEntry | null {
  const name = text(raw.name);
  if (!name) return null;
  const state: ChecksWord =
    raw.status !== "completed" ? "running" : PASSED.includes(text(raw.conclusion)) ? "passed" : "failed";
  return { ...idOf("run", raw.id), name, state, url: https(raw.html_url) ?? https(raw.details_url), ...appOf(raw.app) };
}

function statusOf(raw: Raw): CheckEntry | null {
  const name = text(raw.context);
  if (!name) return null;
  const state: ChecksWord =
    raw.state === "success" ? "passed" : raw.state === "pending" ? "running" : "failed";
  return { ...idOf("status", raw.id), name, state, url: https(raw.target_url) };
}

const githubNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A check's id as CheckEntry keeps it, from GitHub's number for it; nothing when it gave none. */
function idOf(source: "run" | "status", id: unknown): { id?: string } {
  return githubNumber(id) ? { id: `${source}:${id}` } : {};
}

/** The App a check run names, by GitHub's number for it; nothing when it gave none. */
function appOf(app: unknown): { app?: number } {
  return isRaw(app) && githubNumber(app.id) ? { app: app.id } : {};
}

/** One word for a set of checks: the worst of them. */
export function wordOf(entries: readonly CheckEntry[]): ChecksWord {
  if (entries.some((entry) => entry.state === "failed")) return "failed";
  if (entries.some((entry) => entry.state === "running")) return "running";
  return entries.length > 0 ? "passed" : "none";
}

interface RestCommit {
  sha?: unknown;
  html_url?: unknown;
  commit?: { message?: unknown; author?: { name?: unknown; date?: unknown } | null; committer?: { date?: unknown } | null } | null;
  author?: { login?: unknown } | null;
}

function commitOf(raw: RestCommit): CommitEntry | null {
  if (typeof raw.sha !== "string" || typeof raw.html_url !== "string") return null;
  return {
    sha: raw.sha,
    title: text(raw.commit?.message).split("\n", 1)[0]!.trim(),
    author: textOrNull(raw.author?.login) ?? textOrNull(raw.commit?.author?.name),
    at: text(raw.commit?.committer?.date) || text(raw.commit?.author?.date),
    url: raw.html_url,
  };
}

/** Whether an error's path ends in one requested reviewer, which may be empty on its own. */
const onReviewer = (path: unknown): boolean => Array.isArray(path) && path.includes("requestedReviewer");

/** GitHub's own words from an answer's body, as far as the cut-short body holds them. */
function messageOf(error: HttpError): string {
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(error.bodySnippet)?.[1];
  return (said ?? `GitHub answered ${error.status}`).replace(/\\"/g, '"').slice(0, 200);
}

const MERGE_STATES: Record<string, MergeState> = {
  BEHIND: "behind",
  BLOCKED: "blocked",
  CLEAN: "clean",
  DIRTY: "dirty",
  UNSTABLE: "unstable",
  HAS_HOOKS: "has_hooks",
  UNKNOWN: "unknown",
  // Old: a draft. Autopilot holds drafts back itself.
  DRAFT: "blocked",
};

const DECISIONS: Record<string, NonNullable<PullGates["reviewDecision"]>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  REVIEW_REQUIRED: "review_required",
};

const GATE_REVIEW_STATES: Record<string, GateReview["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  DISMISSED: "dismissed",
  COMMENTED: "commented",
};

const isTrue = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

/** A check of the rollup: a check run by its status and conclusion, a commit status by its state. */
function gateCheckOf(raw: Raw): GateCheck | null {
  const required = raw.isRequired === true;
  if (raw.__typename === "CheckRun") {
    const name = text(raw.name);
    if (!name) return null;
    const state: ChecksWord =
      raw.status !== "COMPLETED" ? "running" : PASSED.includes(text(raw.conclusion).toLowerCase()) ? "passed" : "failed";
    return { ...idOf("run", raw.databaseId), name, state, required };
  }
  if (raw.__typename === "StatusContext") {
    const name = text(raw.context);
    if (!name) return null;
    const state: ChecksWord =
      raw.state === "SUCCESS" ? "passed" : raw.state === "PENDING" || raw.state === "EXPECTED" ? "running" : "failed";
    return { name, state, required };
  }
  return null;
}

/**
 * The gates question's answer, part by part. A part named in an error, or missing, is null; so is
 * a part whose `isRequired` GitHub refused on a check, as a check's requirement is the point of it.
 */
function gatesOf(data: Raw, failed: ReadonlySet<GatePart>, refused: string[]): PullGates | null {
  const repository = isRaw(data.repository) ? data.repository : null;
  const part = (name: Exclude<GatePart, "settings">): Raw | null =>
    !failed.has(name) && repository && isRaw(repository[name]) ? repository[name] : null;
  const head = part("head");
  // No such pull request: every part asks for it, and none has it.
  if (!failed.has("head") && repository && repository.head === null) return null;
  const settings = !failed.has("settings") && isRaw(data.settings) ? data.settings : null;
  const verdict = part("verdict");
  const decision = part("decision");
  const queue = part("queue");
  const reviews = part("reviews");
  const asked = part("asked");
  const threads = part("threads");
  const checks = part("checks");

  const methodsOf = (raw: Raw): PullGates["methods"] => {
    const merge = isTrue(raw.mergeCommitAllowed);
    const squash = isTrue(raw.squashMergeAllowed);
    const rebase = isTrue(raw.rebaseMergeAllowed);
    return merge === null || squash === null || rebase === null ? null : { merge, squash, rebase };
  };
  const threadsOf = (raw: Raw): PullGates["threads"] => {
    const found = isRaw(raw.reviewThreads) ? raw.reviewThreads : null;
    if (!found) return null;
    const read = nodes(found);
    return {
      unresolved: read.filter((thread) => thread.isResolved !== true).length,
      complete: (count(found.totalCount) ?? read.length) <= read.length,
    };
  };
  const askedOf = (raw: Raw): PullGates["asked"] => {
    const found = isRaw(raw.reviewRequests) ? raw.reviewRequests : null;
    if (!found) return null;
    return nodes(found).flatMap((request): AskedReviewer[] => {
      const who = isRaw(request.requestedReviewer) ? request.requestedReviewer : null;
      const codeOwner = request.asCodeOwner === true;
      if (!who) return [];
      if (who.__typename === "Team" && text(who.name)) return [{ kind: "team", name: text(who.name), codeOwner }];
      const login = text(who.login).replace(/\[bot\]$/, "");
      return login ? [{ kind: "person", name: login, codeOwner }] : [];
    });
  };
  const checksOf = (raw: Raw): PullGates["checks"] => {
    const last = nodes(raw.commits)[0];
    const commit = last && isRaw(last.commit) ? last.commit : null;
    if (!commit) return null;
    // No rollup: no check has reported on the commit.
    if (commit.statusCheckRollup === null) return { list: [], complete: true };
    const rollup = isRaw(commit.statusCheckRollup) && isRaw(commit.statusCheckRollup.contexts) ? commit.statusCheckRollup.contexts : null;
    if (!rollup) return null;
    const read = nodes(rollup);
    return {
      list: read.flatMap((raw) => gateCheckOf(raw) ?? []),
      complete: (count(rollup.totalCount) ?? read.length) <= read.length && read.length === (Array.isArray(rollup.nodes) ? rollup.nodes.length : 0),
    };
  };

  const decided = decision ? textOrNull(decision.reviewDecision) : undefined;
  return {
    headSha: head ? textOrNull(head.headRefOid) : null,
    mergeState: verdict ? (MERGE_STATES[text(verdict.mergeStateStatus)] ?? null) : null,
    ...(decided === undefined ? {} : { reviewDecision: decided === null ? null : (DECISIONS[decided] ?? undefined) }),
    reviews: reviews && isRaw(reviews.latestOpinionatedReviews)
      ? nodes(reviews.latestOpinionatedReviews).flatMap((review): GateReview[] => {
          const state = GATE_REVIEW_STATES[text(review.state)];
          const sha = isRaw(review.commit) ? textOrNull(review.commit.oid) : null;
          return state ? [{ author: authorOf(review.author), state, sha }] : [];
        })
      : null,
    asked: asked ? askedOf(asked) : null,
    threads: threads ? threadsOf(threads) : null,
    checks: checks ? checksOf(checks) : null,
    methods: settings ? methodsOf(settings) : null,
    queue: queue ? isTrue(queue.isMergeQueueEnabled) : null,
    refused,
  };
}

const METHOD_WORDS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** What the rules of a branch require, every active ruleset's together: the strictest of each. */
export function rulesOf(raw: unknown): BranchRules {
  const rules: BranchRules = { pull: null, checks: null, linear: false, queue: false, other: [] };
  for (const rule of list(raw)) {
    const type = text(rule.type);
    const parameters = isRaw(rule.parameters) ? rule.parameters : {};
    switch (type) {
      case "pull_request": {
        const was = rules.pull;
        const methods = Array.isArray(parameters.allowed_merge_methods)
          ? METHOD_WORDS.filter((method) => (parameters.allowed_merge_methods as unknown[]).includes(method))
          : null;
        rules.pull = {
          approvals: Math.max(was?.approvals ?? 0, count(parameters.required_approving_review_count) ?? 0),
          staleDismissed: (was?.staleDismissed ?? false) || parameters.dismiss_stale_reviews_on_push === true,
          codeOwners: (was?.codeOwners ?? false) || parameters.require_code_owner_review === true,
          lastPush: (was?.lastPush ?? false) || parameters.require_last_push_approval === true,
          threadsResolved: (was?.threadsResolved ?? false) || parameters.required_review_thread_resolution === true,
          // Every ruleset has to allow the way: only the ways all of them allow are left.
          methods: methods === null ? (was?.methods ?? null) : was?.methods ? was.methods.filter((method) => methods.includes(method)) : methods,
        };
        break;
      }
      case "required_status_checks": {
        // Each by its context, and the App (`integration_id`) it has to come from where the rule names one.
        const required = [...(rules.checks?.required ?? [])];
        for (const check of list(parameters.required_status_checks)) {
          const name = text(check.context);
          const app = githubNumber(check.integration_id) ? check.integration_id : null;
          if (name && !required.some((one) => one.name === name && one.app === app)) required.push({ name, app });
        }
        rules.checks = {
          required,
          strict: (rules.checks?.strict ?? false) || parameters.strict_required_status_checks_policy === true,
        };
        break;
      }
      case "required_linear_history":
        rules.linear = true;
        break;
      case "merge_queue":
        rules.queue = true;
        break;
      // Rules about pushes, branch names and tags do not hold a merge back.
      case "creation":
      case "update":
      case "deletion":
      case "non_fast_forward":
      case "branch_name_pattern":
      case "tag_name_pattern":
      case "commit_message_pattern":
      case "commit_author_email_pattern":
      case "committer_email_pattern":
      case "":
        break;
      default:
        if (!rules.other.includes(type)) rules.other.push(type);
    }
  }
  return rules;
}

/** GitHub's answer to a private repository's rules on GitHub Free: no rules, not a failure. */
const NO_RULES_PLAN = /^upgrade to github/i;

/** One repository, read with the tokens it is given: each kind of call with its own. */
export class GitHubPulls implements PullsReader {
  constructor(
    private readonly tokens: RepoTokens,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get base(): string {
    return `${API}/repos/${part(this.owner)}/${part(this.name)}`;
  }

  private async headers(kind: TokenKind): Promise<Record<string, string>> {
    return { ...HEADERS, authorization: `Bearer ${await this.tokens(kind)}` };
  }

  private async rest<T>(kind: TokenKind, path: string): Promise<T> {
    return requestJson<T>("GitHub", `${this.base}${path}`, { method: "GET", headers: await this.headers(kind) }, { fetchImpl: this.fetchImpl });
  }

  /**
   * One GraphQL question about pull requests. One that is not there comes back as null with an
   * error of type NOT_FOUND: that is an answer, not a failure.
   */
  private async graphql(query: string, variables: Record<string, unknown>): Promise<Raw> {
    const answer = await requestJson<{ data?: unknown; errors?: { type?: unknown; message?: unknown; path?: unknown }[] }>(
      "GitHub",
      `${API}/graphql`,
      {
        method: "POST",
        headers: { ...(await this.headers("pulls")), "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
    );
    const errors = Array.isArray(answer?.errors) ? answer.errors : [];
    // A reviewer GitHub will not show the token (a team the App may not read) empties that one
    // reviewer alone: the rest of the answer stands.
    if (errors.some((error) => error?.type !== "NOT_FOUND" && !onReviewer(error?.path))) {
      const words = errors.map((error) => text(error?.message) || "unknown error").join("; ");
      throw new Error(`GitHub: ${words.slice(0, 300)}`);
    }
    const repository = isRaw(answer?.data) ? answer.data.repository : null;
    if (!isRaw(repository)) throw new Error("GitHub: no such repository");
    return repository;
  }

  async openPulls(): Promise<{ pulls: ListedPull[]; more: boolean }> {
    const repository = await this.graphql(OPEN_QUERY, { owner: this.owner, name: this.name, first: OPEN_PULLS });
    const found = isRaw(repository.pullRequests) ? repository.pullRequests : {};
    const pulls = nodes(found).flatMap((raw) => listedPullOf(raw) ?? []);
    return { pulls, more: (count(found.totalCount) ?? 0) > pulls.length };
  }

  async pull(number: number): Promise<PullInfo | null> {
    const repository = await this.graphql(PULL_QUERY, { owner: this.owner, name: this.name, number });
    return isRaw(repository.pullRequest) ? pullInfoOf(repository.pullRequest) : null;
  }

  async checks(sha: string): Promise<CheckSet> {
    if (!SHA.test(sha)) return { word: "none", list: [], complete: false };
    const [runs, statuses] = await Promise.all([
      this.rest<{ total_count?: unknown; check_runs?: unknown }>("checks", `/commits/${sha}/check-runs?per_page=${PAGE}`),
      // The newest status of each context. Its overall state says "pending" when there are none.
      this.rest<{ total_count?: unknown; statuses?: unknown }>("checks", `/commits/${sha}/status?per_page=${PAGE}`),
    ]);
    const runList = list(runs?.check_runs);
    const statusList = list(statuses?.statuses);
    const entries = [
      ...runList.flatMap((raw) => checkRunOf(raw) ?? []),
      ...statusList.flatMap((raw) => statusOf(raw) ?? []),
    ];
    const complete =
      (count(runs?.total_count) ?? runList.length) <= runList.length &&
      (count(statuses?.total_count) ?? statusList.length) <= statusList.length;
    return { word: wordOf(entries), list: entries, complete };
  }

  async suites(sha: string): Promise<SuiteSet> {
    if (!SHA.test(sha)) return { running: 0, failed: 0, complete: false };
    const found = await this.rest<{ total_count?: unknown; check_suites?: unknown }>(
      "checks",
      `/commits/${sha}/check-suites?per_page=${PAGE}`,
    );
    const all = list(found?.check_suites);
    // Other apps' suites are left out: GitHub makes one for each app that may write checks,
    // and one that never runs anything stays queued.
    const actions = all.filter((suite) => isRaw(suite.app) && suite.app.slug === ACTIONS);
    return {
      running: actions.filter((suite) => suite.status !== "completed").length,
      failed: actions.filter((suite) => suite.status === "completed" && !PASSED.includes(text(suite.conclusion))).length,
      complete: (count(found?.total_count) ?? all.length) <= all.length,
    };
  }

  async commits(howMany: number): Promise<CommitEntry[]> {
    const per = Math.min(Math.max(1, Math.trunc(howMany)), PAGE);
    const found = await this.rest<RestCommit[]>("read", `/commits?per_page=${per}`);
    return (Array.isArray(found) ? found : []).flatMap((raw) => commitOf(raw) ?? []);
  }

  async commit(sha: string): Promise<CommitEntry | null> {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;
    try {
      return commitOf(await this.rest<RestCommit>("read", `/commits/${sha}`));
    } catch (error) {
      // 404: no such commit. 422: the start of a sha that names none, or more than one.
      if (error instanceof HttpError && (error.status === 404 || error.status === 422)) return null;
      throw error;
    }
  }

  /**
   * What GitHub's merge rules look at on one pull request, with a token that reads pull requests
   * and checks. GitHub answers what it may and names in its errors what it refused: each such part
   * is null, and the rest stand. A failure of the question as a whole throws.
   */
  async gates(number: number): Promise<PullGates | null> {
    const answer = await requestJson<{ data?: unknown; errors?: { type?: unknown; message?: unknown; path?: unknown }[] }>(
      "GitHub",
      `${API}/graphql`,
      {
        method: "POST",
        headers: { ...(await this.headers("gates")), "content-type": "application/json" },
        body: JSON.stringify({ query: GATES_QUERY, variables: { owner: this.owner, name: this.name, number } }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
    );
    const data = isRaw(answer?.data) ? answer.data : null;
    const errors = Array.isArray(answer?.errors) ? answer.errors : [];
    if (!data) {
      const words = errors.map((error) => text(error?.message) || "unknown error").join("; ");
      throw new Error(`GitHub: ${(words || "no answer").slice(0, 300)}`);
    }
    const failed = new Set<GatePart>();
    const refused: string[] = [];
    for (const error of errors) {
      const path = Array.isArray(error?.path) ? error.path : [];
      // A part is named first under the repository, or is the repository's settings themselves.
      const named = path[0] === "repository" ? path[1] : path[0];
      const gate = GATE_PARTS.find((each) => each === named);
      // One that is not there is an answer: the pull request has no such number.
      if (error?.type === "NOT_FOUND" && (gate === undefined || gate === "head")) continue;
      if (gate === undefined) {
        // An error that names no part leaves nothing known.
        if (path.length === 0) throw new Error(`GitHub: ${(text(error?.message) || "unknown error").slice(0, 300)}`);
        continue;
      }
      failed.add(gate);
      refused.push(`${gate}: ${(text(error?.message) || "refused").slice(0, 120)}`);
    }
    if (!isRaw(data.repository) && !failed.has("head")) throw new Error("GitHub: no such repository");
    return gatesOf(data, failed, refused);
  }

  /**
   * The active rulesets' rules on a branch: GitHub's "Get rules for a branch", which any token of
   * the App may read. A private repository on GitHub Free cannot have rules, and GitHub answers 403
   * "Upgrade to GitHub Pro…": null, no rules. Any other refusal throws.
   */
  async rules(branch: string): Promise<BranchRules | null> {
    const path = branch.split("/").map(part).join("/");
    try {
      return rulesOf(await this.rest<unknown>("gates", `/rules/branches/${path}?per_page=${PAGE}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 403 && NO_RULES_PLAN.test(messageOf(error))) return null;
      throw error;
    }
  }
}

/** One merge, with a token made for it: contents and pull requests, write. */
export class GitHubMerge implements PullsMerger {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  async merge(number: number, sha: string, method: MergeMethod = "merge"): Promise<MergeOutcome> {
    try {
      const done = await requestJson<{ merged?: unknown; sha?: unknown; message?: unknown }>(
        "GitHub",
        `${API}/repos/${part(this.owner)}/${part(this.name)}/pulls/${number}/merge`,
        {
          method: "PUT",
          headers: { ...HEADERS, authorization: `Bearer ${this.token}`, "content-type": "application/json" },
          // GitHub refuses with 409 when the head is no longer this commit.
          body: JSON.stringify({ sha, merge_method: method }),
        },
        { fetchImpl: this.fetchImpl, timeoutMs: 20_000 },
      );
      if (done?.merged === true && typeof done.sha === "string") return { merged: true, sha: done.sha };
      return { merged: false, why: "refused", message: text(done?.message) || "GitHub did not merge it" };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      const message = messageOf(error);
      if (error.status === 409) return { merged: false, why: "moved", message };
      if (error.status === 405) return { merged: false, why: "not_mergeable", message };
      if (error.status === 404) return { merged: false, why: "not_found", message };
      return { merged: false, why: "refused", message };
    }
  }
}
