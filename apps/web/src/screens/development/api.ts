import { apiGet, apiPost } from "../../api/client";
import type {
  CommitsPage,
  ConflictsClaude,
  ExplainRequest,
  FeatureDetail,
  FeatureExplanations,
  FeatureFiles,
  FeatureMergeResult,
  FeaturesPage,
  MergeRequest,
  MergeResult,
  PullExplanation,
  PullsPage,
  RequestedFindings,
  ThreadPostResult,
  TicketsPage,
  UpdateBranchRequest,
  UpdateBranchResult,
} from "../../api/types";
import { withView, type Shown } from "../mine";

/** Development's and Feature detail's calls. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const listed = (key: string) => (body: unknown) =>
  isRecord(body) && Array.isArray(body[key]) && typeof body.generatedAt === "string";

export const FEATURES_KEY = "/api/development/features";
export const PULLS_KEY = "/api/development/pulls";
export const TICKETS_KEY = "/api/development/tickets";
export const COMMITS_KEY = "/api/development/commits";
export const featureKey = (key: string) => `/api/features/${encodeURIComponent(key)}`;

/**
 * The key Files changed is kept under: the ticket and its pull requests' head commits. A head
 * commit's changes never change, so they are read once; a new commit is a new key.
 */
export const filesKey = (key: string, heads: readonly string[]) => `${featureKey(key)}/files?at=${heads.join(",")}`;

const isFeatureFiles = (body: unknown): body is FeatureFiles =>
  isRecord(body) &&
  typeof body.key === "string" &&
  Array.isArray(body.pulls) &&
  body.pulls.every(
    (pull: unknown) =>
      isRecord(pull) &&
      isRecord(pull.pull) &&
      typeof pull.headSha === "string" &&
      (pull.changed === null || Array.isArray(pull.changed)) &&
      typeof pull.tooLarge === "boolean",
  ) &&
  typeof body.generatedAt === "string";

/** What each of a ticket's pull requests changes, file by file. */
export function getFeatureFiles(key: string, signal?: AbortSignal): Promise<FeatureFiles> {
  return apiGet(`${featureKey(key)}/files`, isFeatureFiles, signal, FEATURE_REFUSED);
}

const EXPLAIN_STATES: readonly unknown[] = ["none", "explaining", "ready", "failed"];

const isPullExplanation = (body: unknown): body is PullExplanation =>
  isRecord(body) &&
  isRecord(body.pull) &&
  typeof body.pull.repo === "string" &&
  typeof body.pull.number === "number" &&
  typeof body.headSha === "string" &&
  EXPLAIN_STATES.includes(body.state) &&
  (body.explanation === null ||
    (isRecord(body.explanation) &&
      typeof body.explanation.headSha === "string" &&
      typeof body.explanation.problem === "string" &&
      // Older explanations have a paragraph (fix); newer ones a line and a list (summary, now).
      (typeof body.explanation.fix === "string" ||
        (typeof body.explanation.summary === "string" && Array.isArray(body.explanation.now))) &&
      Array.isArray(body.explanation.files) &&
      Array.isArray(body.explanation.check)));

const isFeatureExplanations = (body: unknown): body is FeatureExplanations =>
  isRecord(body) &&
  typeof body.key === "string" &&
  Array.isArray(body.pulls) &&
  body.pulls.every(isPullExplanation) &&
  typeof body.canExplain === "boolean" &&
  typeof body.generatedAt === "string";

const EXPLAIN_REFUSED: Readonly<Record<string, string>> = {
  busy: "Every agent slot is busy. Ask again when a run ends.",
  "no such ticket": "Linear has no such ticket in the team.",
  "the ticket has no such pull request": "The ticket no longer has this pull request. Refresh to see its pull requests.",
  "name a pull request": "That pull request could not be named. Refresh and try again.",
  "Autopilot has no bucket to keep explanations in yet": "Autopilot has nowhere to keep explanations yet.",
  "the explanation is busy with another change": "Someone else asked at the same moment. Try again in a moment.",
};

/**
 * A person asks Claude to explain one of a ticket's pull requests. Nothing starts while one is
 * under way. `again` is Explain again for one already written of the head commit: it is written
 * afresh. The page's own read starts the rest (FeatureDetail.explanations).
 */
export function explainFix(key: string, repo: string, number: number, how: { again?: boolean } = {}): Promise<PullExplanation> {
  const asked: ExplainRequest = how.again ? { repo, number, again: true } : { repo, number };
  return apiPost(`${featureKey(key)}/explanations`, asked, isPullExplanation, EXPLAIN_REFUSED);
}

export function getFeatures(signal?: AbortSignal, everyone: Shown | boolean = null): Promise<FeaturesPage> {
  return apiGet(withView(FEATURES_KEY, everyone), (body): body is FeaturesPage => listed("features")(body), signal);
}

export function getPulls(signal?: AbortSignal, everyone: Shown | boolean = null): Promise<PullsPage> {
  return apiGet(
    withView(PULLS_KEY, everyone),
    (body): body is PullsPage =>
      listed("pulls")(body) && Array.isArray((body as PullsPage).unread) && Array.isArray((body as PullsPage).stale),
    signal,
  );
}

export function getTickets(signal?: AbortSignal, everyone: Shown | boolean = null): Promise<TicketsPage> {
  return apiGet(withView(TICKETS_KEY, everyone), (body): body is TicketsPage => listed("tickets")(body), signal);
}

export function getCommits(signal?: AbortSignal): Promise<CommitsPage> {
  return apiGet(
    COMMITS_KEY,
    (body): body is CommitsPage =>
      listed("commits")(body) && Array.isArray((body as CommitsPage).unread) && Array.isArray((body as CommitsPage).stale),
    signal,
  );
}

function isFeature(body: unknown): body is FeatureDetail {
  return (
    isRecord(body) &&
    typeof body.key === "string" &&
    typeof body.title === "string" &&
    Array.isArray(body.repos) &&
    Array.isArray(body.thread) &&
    Array.isArray(body.runs) &&
    Array.isArray(body.questions) &&
    isRecord(body.can) &&
    Array.isArray(body.can.merge) &&
    isRecord(body.ages) &&
    typeof body.ages.linear === "string" &&
    typeof body.generatedAt === "string" &&
    // The fix, explained, read with the page: left out by an older API, null when not read.
    (body.explanations === undefined || body.explanations === null || isFeatureExplanations(body.explanations))
  );
}

/** What a ticket's page is told for a ticket Autopilot has not worked on, or that Linear does not have. */
export const NOT_AUTOPILOTS = "Linear has no such ticket in the team, or it is not one of Autopilot's.";

const FEATURE_REFUSED: Readonly<Record<string, string>> = {
  "no such ticket": NOT_AUTOPILOTS,
};

/** One feature in full. A key Linear does not have in the team is said in words. */
export function getFeature(key: string, signal?: AbortSignal): Promise<FeatureDetail> {
  return apiGet(featureKey(key), isFeature, signal, FEATURE_REFUSED);
}

const MERGE_REFUSED: Readonly<Record<string, string>> = {
  "name a pull request and its head commit": "That pull request could not be named. Refresh and try again.",
};

/** Merges one pull request, if its head is still the commit the page showed. */
export function mergePull(pull: MergeRequest): Promise<MergeResult> {
  return apiPost(
    "/api/pulls/merge",
    pull,
    (body): body is MergeResult =>
      isRecord(body) &&
      ((body.merged === true && typeof body.sha === "string") || (body.merged === false && typeof body.reason === "string")),
    MERGE_REFUSED,
  );
}

const REVIEW_REFUSED: Readonly<Record<string, string>> = {
  busy: "Every agent slot is busy. Ask again when a run ends.",
  "the pull request is not open": "The pull request is not open any more.",
  "no such pull request": "GitHub has no such pull request.",
  "name a pull request": "That pull request could not be named. Refresh and try again.",
};

/** Asks Codex to review a pull request. Its verdict comes as a comment on it. */
export function askCodex(repo: string, number: number): Promise<{ runId: string }> {
  return apiPost(
    "/api/pulls/review",
    { repo, number },
    (body): body is { runId: string } => isRecord(body) && typeof body.runId === "string",
    REVIEW_REFUSED,
  );
}

const FEATURE_MERGE_REFUSED: Readonly<Record<string, string>> = {
  "name the pull requests to merge": "The pull requests could not be named. Refresh and try again.",
  "name every open pull request of the feature, in the plan's order":
    "The feature's pull requests changed since this page read them. Refresh and try again.",
  "the feature has no open pull request": "The feature has no open pull request to merge.",
  "no such ticket": "Linear has no such ticket in the team.",
  "pick a model and an effort from the list": "Pick a model and an effort from the list.",
};

/**
 * Merges every open pull request of the feature, in the plan's order, as the server checks each
 * just before its merge; the first that may not be merged stops the rest. A ticket that does not
 * wait on a merge, or a part that does not allow one, is refused before any is tried.
 *
 * A pull request that conflicts with its base branch is not merged now: Claude fixes its
 * conflicts first, and Autopilot merges after by itself (`fixing` in the answer). `claude` is
 * the model and effort that fix runs on; left out, the server's default.
 */
export function mergeFeature(key: string, pulls: MergeRequest[], claude?: ConflictsClaude): Promise<FeatureMergeResult> {
  return apiPost(
    `${featureKey(key)}/merge`,
    claude === undefined ? { pulls } : { pulls, model: claude.model, effort: claude.effort },
    (body): body is FeatureMergeResult =>
      isRecord(body) &&
      Array.isArray(body.merged) &&
      Array.isArray(body.untried) &&
      (body.refused === null || typeof body.refused === "string"),
    FEATURE_MERGE_REFUSED,
  );
}

/**
 * Update branch: the base branch merged into one of the ticket's open pull requests, in the
 * name of whoever presses, only while its head is still the commit the page showed. The answer
 * says what was done, in a sentence, whether or not it was.
 */
export function updateBranch(key: string, ask: UpdateBranchRequest): Promise<UpdateBranchResult> {
  return apiPost(
    `${featureKey(key)}/update-branch`,
    ask,
    (body): body is UpdateBranchResult => isRecord(body) && typeof body.updated === "boolean" && typeof body.said === "string",
    {
      "name a pull request and its head commit": "The pull request could not be named. Refresh and try again.",
      "no such ticket": "Linear has no such ticket in the team.",
    },
  );
}

const POST_REFUSED: Readonly<Record<string, string>> = {
  "say it in 1 to 4000 characters": "Write between 1 and 4,000 characters.",
  "the ticket is closed": "The ticket is closed in Linear.",
  "no such ticket": "Linear has no such ticket in the team.",
  "Autopilot is working on this ticket": "Autopilot is working on this ticket now. Try again when it stops.",
  "no questions are waiting": "No questions are waiting for an answer.",
  "the feature has no open pull request": "The feature has no open pull request to change.",
  "the team has no autopilot label": "The team has no autopilot label in Linear.",
  "send the post's key": "The page sent it incompletely. Refresh and send it again.",
  "Autopilot has no bucket to keep track of posts yet": "Autopilot has nowhere to keep track of posts yet, so nothing was sent.",
  "another post to this ticket is on its way": "Another post to this ticket is on its way. Try again in a moment.",
  "the post stopped partway: send it again": "It stopped partway. Send it again: nothing is written twice.",
  "the ticket has more comments than Autopilot reads": "The ticket has more comments than Autopilot reads. Post it in Linear instead.",
  "the feature does not wait on a merge": "The feature no longer waits on a merge. Refresh to see where it stands.",
  "the ticket has not stopped": "The ticket is no longer stopped. Refresh to see where it stands.",
  "questions are waiting for an answer": "Claude's questions wait for an answer. Answering starts it again.",
  "the code review has changed": "The code review has changed since this page was read. Look at the findings again, then send.",
};

const isPosted = (body: unknown): body is ThreadPostResult => isRecord(body) && body.ok === true;

/**
 * Answers Claude's questions: the answer goes to the ticket, and the run starts again. `postKey`
 * is the post's own: sent again with it, nothing is written twice.
 */
export function answerQuestions(key: string, text: string, postKey: string): Promise<ThreadPostResult> {
  return apiPost(`${featureKey(key)}/answer`, { text, key: postKey }, isPosted, POST_REFUSED);
}

/**
 * Asks for changes: they go to the ticket, and a run continues on the open pull request. The code
 * review's findings the person ticked go by pull request and id, and only when there are some:
 * the server writes their text.
 */
export function requestChanges(key: string, text: string, postKey: string, findings: readonly RequestedFindings[] = []): Promise<ThreadPostResult> {
  const body = findings.length > 0 ? { text, key: postKey, findings } : { text, key: postKey };
  return apiPost(`${featureKey(key)}/request-changes`, body, isPosted, POST_REFUSED);
}

/**
 * Starts a ticket that stopped again. Words for Claude, when there are any, go to the ticket
 * first, where the run reads them.
 */
export function tryAgain(key: string, text: string, postKey: string): Promise<ThreadPostResult> {
  return apiPost(`${featureKey(key)}/retry`, { text, key: postKey }, isPosted, POST_REFUSED);
}

const START_OVER_REFUSED: Readonly<Record<string, string>> = {
  ...POST_REFUSED,
  "the ticket is held": "The ticket waits for the tickets that block it. Start it anyway first, or wait for them.",
  "a pull request of this ticket is open: merge or close it first": "A pull request of this ticket is open. Merge or close it first.",
};

/**
 * Starts a ticket that stopped over: its next run begins from the ticket as it is now, on a new
 * branch. `postKey` is the press's own: sent again with it, the ticket's note is not written twice.
 */
export function startOver(key: string, postKey: string): Promise<ThreadPostResult> {
  return apiPost(`${featureKey(key)}/start-over`, { key: postKey }, isPosted, START_OVER_REFUSED);
}

const START_REFUSED: Readonly<Record<string, string>> = {
  ...POST_REFUSED,
  busy: "Every agent slot is in use. Send it when a run ends.",
  "Autopilot is paused": "Autopilot is paused. Resume it to start the ticket.",
  "the ticket is not held": "The ticket no longer waits. Refresh to see where it stands.",
  "Autopilot holds no tickets without its bucket": "Autopilot has nowhere to keep track of held tickets yet.",
};

/**
 * Starts a held ticket now, though what blocks it in Linear has not merged. `already`: it was
 * started before this press, by itself or by someone.
 */
export async function startAnyway(key: string): Promise<{ already: boolean }> {
  const started = await apiPost(
    `${featureKey(key)}/start-anyway`,
    {},
    (body): body is { ok: true; already?: unknown } => isRecord(body) && body.ok === true,
    START_REFUSED,
  );
  return { already: started.already === true };
}

/** Takes a ticket that stopped off Autopilot: its label comes off. */
export function takeOffAutopilot(key: string): Promise<{ ok: true }> {
  return apiPost(`${featureKey(key)}/drop`, {}, (body): body is { ok: true } => isRecord(body) && body.ok === true, POST_REFUSED);
}
