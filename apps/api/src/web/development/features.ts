import {
  ANSWERS_HEADING,
  type ConflictWord,
  repoByKey,
  repositories,
  TRIGGER_LABEL,
  isRecord,
  mapTitleToRepo,
  pullOverWords,
  type FeatureDetail,
  type FeatureFiles,
  type FeatureMergeResult,
  type FeaturePart,
  type FeatureRepoRow,
  type FeatureRow,
  type FeatureRun,
  type Gate,
  type GitHubNeeds,
  type MergeRequest,
  type NextKind,
  type PartStage,
  type PendingAsk,
  type PullFiles,
  type PullRef,
  type RepoKey,
  type RepoReadiness,
  type RepoTarget,
  type StoppedOnPull,
  type ThreadEntry,
  type TicketPart,
  type TicketRow,
  THREAD_POST_MAX,
  readRequestedFindings,
  REQUESTED_MORE,
  type RequestedFindings,
  readUsageNote,
  usageTotal,
  repoWord,
  MERGE_AS_WORDS,
  type ActAsWhy,
} from "@autopilot/core";
import { keepDropped } from "../../insights-rows";
import { createHash } from "node:crypto";
import type { MergeMethod, OpenPull, PullDetail } from "@autopilot/connectors/github-pulls";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { keepMerge } from "../../insights-days";
import { safeReason } from "../../errors";
import { ticketOf } from "../../github-mirror";
import { pullsNaming } from "../../ground-truth";
import { goneWithoutWord, liveRuns } from "../../live";
import {
  UpstreamError,
  accountIn,
  askGitHub,
  buildHome,
  loadHome,
  notesOf,
  pullKey,
  pullsToAsk,
  questionsIn,
  readPullLink,
  sinceStartedOver,
  standing,
  type PullAsk,
  type Seen,
} from "../../home";
import { json, type HttpResponse } from "../../http";
import { NOTE_MARKER, WEB_POST_HEAD, addsToIn, mergedByIn, readNote, startOverComment, startedOverBy, type NoteKind } from "../../messages";
import { REPO_LINE } from "../runs/notes";
import type { Deps } from "../../ports";
import { checkRepos, runsWorkflowsNow, runsWorkflowsOnChanges } from "../../repo-checks";
import { readPause } from "../../store";
import {
  appLoginOf,
  byAutopilot,
  codexOf,
  failedIds,
  failedNames,
  forgetPull,
  freshPull,
  freshState,
  itemsOf,
  mergeBlock,
  openPullsOf,
  pullDetailOf,
  pullsIn,
  reportedBlock,
  reviewOf,
  screensIn,
  sectionOf,
  stateOf,
  targetOf,
  type FreshPull,
  type OpenPullFacts,
  type Own,
  type PullDetailFacts,
} from "./facts";
import { MergeStopped, howActs, mergeHand, type MergeHand, type Presser } from "./as-person";
import { openedAsOf, ownOf as ownPullsOf } from "./own-pulls";
import type { ConditionalObjects } from "../settings/lease";
import { CONFLICTS_BLOCK, CONFLICTS_NO_BUCKET, conflictsPick, fixAtWork, fixBlock, startFix, ticketFor } from "./conflict-fixes";
import { diffBudgetFor, pullChanges } from "./diff";
import { githubRead } from "./gates";
import { pageExplanations } from "./explanations";
import { readFixes, rowWith, working } from "./fixing";
import { blockerMerged, heldWords, readHeld } from "../../held";
import { readWaitsOrNone, readWaitsRecordOrUnknown } from "../../waits";
import { closeParked, readShownPending } from "../runs/sessions";
import { stopTicketRuns } from "../runs/stop";
import { TicketClosed, type FeatureIssue } from "./linear";
import { requestedFromReviews, withFindings } from "./review-findings";
import {
  POST_MARGIN_MS,
  PostLeaseLost,
  STARTUP_MS,
  holdPostLease,
  readPostLock,
  readPostRecord,
  releasePostLease,
  takePostLease,
  writePostRecord,
  type PostLease,
  type PostRecord,
} from "./posts";
import { viewWord, type View } from "../team/mine";
import { runAutoKeptNow } from "../settings/run-auto";
import { autoMergeLine, autoMergedIndex, autoMergedOf, autoMergedWords, pagePart, type AutoMergeEntry } from "./auto-merge";
import { asReviewed, withReviewEntries } from "../reviews/detail";
import { homeFor } from "../team/shown";

/**
 * Development's Features tab and Feature detail. A feature is one of Autopilot's tickets: its
 * share in each repository, read from Autopilot's notes (its own record of them, own-notes.ts)
 * and the pull requests on GitHub. A merge, an answer and a request for changes are made here too.
 */

/**
 * The kinds of state a ticket is over in, for a merge and for a post. Linear has a kind of its
 * own for duplicates. Done is not one: Linear marks a ticket Done when its first pull request
 * merges, and the plan's other parts may still be open then.
 */
const DROPPED = ["canceled", "duplicate"];

/** The label that makes a ticket Autopilot's, when the ticket carries it. */
const labelOf = (issue: FeatureIssue) => issue.labels.find((each) => each.name.trim().toLowerCase() === TRIGGER_LABEL);
const hasLabel = (issue: FeatureIssue) => labelOf(issue) !== undefined;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const isTeamKey = (deps: Deps, key: string) =>
  new RegExp(`^${escaped(deps.env.teamKey)}-[1-9]\\d{0,6}$`).test(key);

const time = (iso: string | null | undefined) => Date.parse(iso ?? "") || 0;
const linearUrl = (url: string) => /^https:\/\/linear\.app\//.test(url);

/**
 * Where one repository's share of a feature stands. `open` is GitHub's word on its open pull
 * request: undefined when GitHub was not asked or did not answer.
 */
export function stageOf(
  parts: readonly TicketPart[],
  index: number,
  row: Pick<TicketRow, "status" | "repo" | "held">,
  open: OpenPull | null | undefined,
  own: Own,
): PartStage {
  const part = parts[index]!;
  const current = parts.findIndex((each) => each.repo === row.repo);
  if (part.pull) {
    if (part.pull.state === "merged") return "merged";
    if (part.pull.state === "closed") return "closed";
    // A run is adding to it: it is not ready for anybody until that run is over.
    if (row.status === "agent_working" && index === current) return "implementing";
    if (!open) return "open";
    if (open.checks === "failed") return "checks_failed";
    if (reviewOf(open, own).review === "changes") return "changes_asked";
    if (open.checks === "running") return "checks_running";
    return "ready_to_merge";
  }
  // Without a pull request: where the ticket's run is decides it.
  const before = current !== -1 && index < current;
  switch (row.status) {
    case "queued":
      return row.held ? "held" : "queued";
    case "agent_working":
      return index === current ? "implementing" : before ? "no_pull" : "waiting";
    case "blocked":
    case "failed":
      return index === current ? "stopped" : before ? "no_pull" : "waiting";
    default:
      return "no_pull";
  }
}

function nextOf(row: TicketRow, gate: Gate | undefined, questions: number, stages: PartStage[]): { kind: NextKind; label: string } {
  if (gate?.kind === "questions") {
    return { kind: "answer", label: questions === 1 ? "Answer 1 question" : `Answer ${questions} questions` };
  }
  switch (row.status) {
    case "needs_you":
      // Only what Autopilot may merge is offered to be merged: a ticket that waits on a pull
      // request a person opened for it has no card, and is looked at.
      return gate?.kind === "ready_to_merge" &&
        stages.includes("ready_to_merge") &&
        stages.every((stage) => ["ready_to_merge", "merged", "no_pull"].includes(stage))
        ? { kind: "merge", label: "Merge feature" }
        : { kind: "merge", label: "Review" };
    case "agent_working":
      return { kind: "watch", label: "Watch live" };
    case "queued":
      return { kind: "wait", label: "Starting" };
    case "blocked":
    case "failed":
      return { kind: "open", label: "See why it stopped" };
    case "merged":
    case "done":
      return { kind: "done", label: "Done" };
    default:
      return { kind: "done", label: "Cancelled" };
  }
}

/**
 * The open pull requests of every repository a list of tickets has one open in, and the time of
 * the oldest list. A list GitHub could not give again is the last one it gave, with its time.
 */
async function openListsFor(
  deps: Deps,
  tickets: readonly TicketRow[],
): Promise<{ lists: Map<string, OpenPullFacts[]>; at: number }> {
  const repos = new Set<string>();
  for (const ticket of tickets) {
    for (const part of ticket.parts ?? []) {
      if (part.pull?.state === "open") repos.add(part.pull.repo.toLowerCase());
    }
  }
  const lists = new Map<string, OpenPullFacts[]>();
  let at = deps.now();
  await Promise.all(
    [...repos].map(async (repo) => {
      const target = targetOf(repo);
      if (!target) return;
      try {
        const list = await openPullsOf(deps, target);
        lists.set(repo, pullsIn(list));
        at = Math.min(at, list.at);
      } catch (error) {
        deps.recent.note("GET /api/development/features", `GitHub could not list ${target.name}: ${safeReason(error)}`);
      }
    }),
  );
  return { lists, at };
}

/** GitHub's word on a part's open pull request. None when it is not known now: checks from before are not. */
function openPullFor(lists: ReadonlyMap<string, OpenPullFacts[]>, part: TicketPart): OpenPull | undefined {
  if (part.pull?.state !== "open") return undefined;
  const pull = lists.get(part.pull.repo.toLowerCase())?.find((each) => each.number === part.pull!.number);
  return pull?.checksStale ? undefined : pull;
}

function featureRow(
  row: TicketRow,
  gate: Gate | undefined,
  questions: number,
  lists: ReadonlyMap<string, OpenPullFacts[]>,
  own: Own,
): FeatureRow {
  const parts = row.parts ?? [];
  const shown: FeaturePart[] = parts.map((part, index) => ({
    repo: part.repo,
    stage: fixStage(part, row.conflicts) ?? stageOf(parts, index, beforeFix(row), openPullFor(lists, part), own),
    pull: part.pull ? { repo: part.pull.repo, number: part.pull.number, url: part.pull.url, state: part.pull.state } : null,
  }));
  return {
    key: row.key,
    title: row.title,
    url: row.url,
    status: row.status,
    parts: shown,
    // A fix's steps are on the ticket's page, and so is what a held ticket waits for.
    next: row.held
      ? { kind: "open", label: "See what it waits for" }
      : row.conflicts && working(row.conflicts)
        ? { kind: "open", label: "Follow the fix" }
        : nextOf(row, gate, questions, shown.map((part) => part.stage)),
    updatedAt: row.updatedAt,
    ...(row.conflicts ? { conflicts: row.conflicts } : {}),
    ...(row.held ? { held: row.held } : {}),
  };
}

/**
 * The stage of the pull request whose merge conflicts are being fixed, or whose merge waits on
 * that fix (fixing.ts). Undefined for any other.
 */
function fixStage(part: TicketPart, conflicts: ConflictWord | undefined): PartStage | undefined {
  if (!conflicts || !working(conflicts) || part.pull?.state !== "open") return undefined;
  if (part.pull.number !== conflicts.number || part.pull.repo.toLowerCase() !== conflicts.repo.toLowerCase()) return undefined;
  return conflicts.state === "fixing" ? "fixing_conflicts" : "merging";
}

/** A ticket whose fix goes, as it stood before: its other pull requests are where they were, none of them being coded. */
const beforeFix = <T extends Pick<TicketRow, "status" | "repo" | "conflicts">>(row: T): T =>
  row.conflicts && working(row.conflicts) ? { ...row, status: "needs_you" } : row;

/** GET /api/development/features. Its time is the oldest behind it: the notes', or a list's. */
export async function featuresPage(deps: Deps, view: View): Promise<HttpResponse> {
  // Cut to whose tickets the call asks for (web/team/shown.ts).
  const home = await homeFor(deps, await loadHome(deps), view);
  const { lists, at } = await openListsFor(deps, home.tickets);
  const own = await ownPullsOf(deps, [...lists.values()].flat());
  // The merges Autopilot made by itself (auto-merge.ts): a merged part says so.
  const auto = await autoMergedIndex(deps);
  const features = home.tickets.map((row) => {
    const gate = home.gates.find((each) => each.ticketKey === row.key);
    const questions = gate ? (home.cards?.[gate.id]?.questions.length ?? 0) : 0;
    const feature = withAutoMerged(featureRow(row, gate, questions, lists, own), auto);
    // One the person reviews, not theirs (reviews/lists.ts): what it leads to is the review, not its person's merge or answer.
    return view.reviews?.has(row.key) ? asReviewed(feature) : feature;
  });
  const oldest = Math.min(Date.parse(home.generatedAt) || deps.now(), at);
  return json(200, { features, generatedAt: new Date(oldest).toISOString(), view: viewWord(view) });
}

/** A row whose merged parts Autopilot merged by itself says so, part by part. */
function withAutoMerged<T extends { parts: FeaturePart[] }>(row: T, auto: ReadonlyMap<string, AutoMergeEntry>): T {
  if (auto.size === 0) return row;
  const parts = row.parts.map((part) => {
    const merged = part.pull?.state === "merged" ? autoMergedOf(auto, part.pull.repo, part.pull.number) : undefined;
    return merged ? { ...part, autoMerged: merged } : part;
  });
  return { ...row, parts };
}

/** The thread's entries for the ticket's pull requests Autopilot merged by itself. */
function autoMergedEntries(key: string, auto: ReadonlyMap<string, AutoMergeEntry>): ThreadEntry[] {
  return [...auto.values()]
    .filter((entry) => entry.ticket === key)
    .map((entry) => ({
      id: `auto-merge:${entry.repo}#${entry.number}`.toLowerCase(),
      kind: "merged" as const,
      who: { kind: "agent" as const, name: "Autopilot", avatarUrl: null },
      text: autoMergedWords(entry.as),
      items: [],
      at: entry.at,
      merged: { repo: entry.repo, number: entry.number, as: entry.as },
    }));
}

/** The ticket as the board would give it: only Autopilot's own notes count as notes. */
export function boardIssueOf(issue: FeatureIssue): BoardIssue {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    updatedAt: issue.updatedAt,
    stateType: issue.stateType,
    notes: issue.comments
      .filter((comment) => comment.user?.me === true && comment.body.startsWith(NOTE_MARKER))
      .map((comment) => ({ id: comment.id, body: comment.body, createdAt: comment.createdAt })),
  };
}

async function featureIssue(deps: Deps, key: string): Promise<FeatureIssue | null> {
  try {
    const issue = await (await deps.ui.development.linear()).feature(key);
    if (!issue || issue.teamKey !== deps.env.teamKey || !linearUrl(issue.url)) return null;
    return issue;
  } catch (error) {
    throw new UpstreamError("Linear", error);
  }
}

/** The pull requests GitHub has under a ticket's key, by the ticket's key: what buildHome takes. */
type Found = ReadonlyMap<string, readonly PullAsk[]>;

/**
 * Each pull request the ticket's notes name, in full, by pullKey, and the time of the oldest
 * read behind them. Null for one GitHub does not have.
 *
 * With `shown`, for a page that shows the ticket: also the ones GitHub has under the ticket's
 * key that the notes do not name (ground-truth.ts), given back as `found`. One of those that
 * cannot be read is left out. A merge, a post and a drop go without them: they are decided on
 * Autopilot's own pull requests.
 */
async function detailsOf(
  deps: Deps,
  board: BoardIssue,
  shown = false,
): Promise<{ details: Map<string, PullDetailFacts | null>; at: number | null; found: Found }> {
  const details = new Map<string, PullDetailFacts | null>();
  let at: number | null = null;
  const own = pullsToAsk([board]);
  // Asked for alongside the ticket's own. When GitHub's lists cannot be had, there are none.
  const naming = shown ? pullsNaming(deps, [board.identifier]).catch(() => null) : null;
  const read = async (ask: PullAsk) => {
    const kept = await pullDetailOf(deps, ask.owner, ask.name, ask.number);
    details.set(pullKey(ask), kept.value);
    at = Math.min(at ?? kept.at, kept.at);
  };
  try {
    await Promise.all(own.map(read));
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }
  const others = ((await naming)?.get(board.identifier) ?? [])
    .map((each) => each.ask)
    .filter((ask) => !own.some((mine) => pullKey(mine) === pullKey(ask)));
  await Promise.all(others.map((ask) => read(ask).catch(() => undefined)));
  return { details, at, found: new Map([[board.identifier, others]]) };
}

/** Each pull request's state, from what was read of it in full. */
const statesOf = (details: ReadonlyMap<string, PullDetailFacts | null>) =>
  new Map([...details].map(([key, detail]): [string, PullState | null] => [key, detail ? stateOf(detail) : null]));

/**
 * Where a ticket stands now: its row, the card that waits on a person, Claude's questions. Its
 * pull requests' states are as the caller read them: kept for a page, fresh for a merge.
 */
function whereItStands(
  board: BoardIssue,
  pulls: ReadonlyMap<string, PullState | null>,
  nowMs: number,
  live: ReadonlySet<string> | null = null,
  /** For a page that shows the ticket: what GitHub has under its key (detailsOf). */
  found?: Found,
) {
  const home = buildHome([board], pulls, nowMs, undefined, live, found);
  const row = home.tickets[0];
  const gate = home.gates[0];
  return { row, gate, questions: gate ? (home.cards[gate.id]?.questions ?? []) : [] };
}

/** The runs under way now, as ECS has their workers (live.ts). Null when ECS cannot be asked. */
async function liveNow(deps: Deps): Promise<ReadonlySet<string> | null> {
  return liveRuns(await deps.launcher.recentTasks().catch(() => null));
}

/**
 * The ticket as a merge sees it. Linear marks a ticket Done when its first pull request merges,
 * so one that is Done may still have parts to merge: for a merge it stands as an open ticket
 * would in every way, and a refusal names what holds it, such as a run going.
 */
const asMerging = (board: BoardIssue): BoardIssue =>
  board.stateType === "completed" ? { ...board, stateType: "started" } : board;

const NONE_GIVEN = /^\((?:none given|none reported)\)$/i;
const said = (text: string | null) => (text === null || NONE_GIVEN.test(text.trim()) ? null : text);

function repoRow(
  parts: readonly TicketPart[],
  index: number,
  row: TicketRow,
  details: ReadonlyMap<string, PullDetailFacts | null>,
  own: Own,
  repos: readonly RepoReadiness[] | null,
): FeatureRepoRow {
  const part = parts[index]!;
  const detail = part.pull ? (details.get(`${part.pull.repo}#${part.pull.number}`.toLowerCase()) ?? null) : null;
  // Checks from before are not known now: the stage does not stand on them.
  const open = detail?.state === "open" && !detail.checksStale ? detail : null;
  const deploy = repos?.find((repo) => repo.repo === part.repo)?.checks?.find((check) => check.key === "deploy");
  // The repository's own title prefix, as Settings, Repositories has it now.
  const prefix = repoByKey(part.repo)?.prefix;
  const base: FeatureRepoRow = {
    repo: part.repo,
    ...(prefix ? { prefix } : {}),
    stage: fixStage(part, row.conflicts) ?? stageOf(parts, index, beforeFix(row), part.pull?.state === "open" ? open : undefined, own),
    pull: null,
    checks: null,
    checksStale: false,
    checksNote: null,
    review: null,
    reviewBy: null,
    deploy: deploy && deploy.ok !== null ? deploy.detail : null,
    evidence: null,
  };
  if (!detail || !part.pull) return base;
  const passed = detail.checkList.filter((check) => check.state === "passed").length;
  const running = detail.checkList.filter((check) => check.state === "running").length;
  const auto = byAutopilot(detail, own);
  const review = detail.state === "open" ? reviewOf(detail, own) : null;
  const openedAs = openedAsOf(detail, own);
  return {
    ...base,
    pull: {
      repo: part.pull.repo,
      number: detail.number,
      url: detail.url,
      state: detail.state,
      title: detail.title,
      draft: detail.draft,
      branch: detail.branch,
      headSha: detail.headSha,
      files: detail.files,
      additions: detail.additions,
      deletions: detail.deletions,
      mergeable: detail.mergeable,
    },
    checks: detail.state === "open" ? detail.checks : null,
    checksStale: detail.state === "open" && detail.checksStale === true,
    checksNote:
      detail.checkList.length === 0
        ? null
        : running > 0
          ? `${passed} of ${detail.checkList.length} passed, ${running} running`
          : `${passed} of ${detail.checkList.length} passed`,
    review: review?.review ?? null,
    reviewBy: review?.by ?? null,
    ...(openedAs ? { openedAs } : {}),
    evidence: {
      checksStale: detail.checksStale === true,
      summary: auto ? said(sectionOf(detail.body, "Summary")) : null,
      ran: auto ? said(sectionOf(detail.body, "Checks")) : null,
      checks: detail.checkList.map((check) => ({ name: check.name, state: check.state, url: check.url })),
      screens: screensIn(detail.body),
      codex: codexOf(detail, own),
      notDone: auto ? itemsOf(sectionOf(detail.body, "Not done by Autopilot")) : [],
    },
  };
}

const CLAUDE = { kind: "agent" as const, name: "Claude", avatarUrl: null };

const cut = (text: string, max: number) => {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

/** The plan's summary and its parts, from the note that holds the plan. */
export function planOf(body: string): { summary: string; parts: string[] } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const summary: string[] = [];
  let i = 1;
  for (; i < lines.length && !lines[i]!.startsWith("**Part "); i++) {
    if (lines[i]!.startsWith(">")) summary.push(lines[i]!.replace(/^>\s?/, ""));
  }
  const parts: string[] = [];
  for (; i < lines.length; i++) {
    const head = /^\*\*Part ([1-9]) of ([1-9]): `([^`]+)`\*\*$/.exec(lines[i]!.trim());
    if (!head) continue;
    const task = lines
      .slice(i + 1)
      .find((line) => line.startsWith(">") && line.replace(/^>\s?/, "").trim() !== "");
    const target = targetOf(head[3]!);
    const where = target ? repoWord(target.key) : head[3]!;
    parts.push(`${where}: ${cut((task ?? "").replace(/^>\s?/, ""), 300)}`);
  }
  return { summary: cut(summary.join("\n"), 2_000), parts };
}


/** The comment for a person's words: who, from where, then the words as they wrote them. */
export function postComment(kind: PostKind, login: string, text: string): string {
  const head = `**${POST_HEADS[kind]}** by ${login} from the web app`;
  // Trying again takes words or none.
  return text === "" ? `${head}.` : `${head}:\n\n${text}`;
}

/** What a person sends from the page: an answer, changes, or a ticket that stopped to try again. */
export type PostKind = "answer" | "changes" | "retry";

/** What a press on the page sends through the post's steps: a post, or a ticket to start over. */
export type SendKind = PostKind | "start_over";

const POST_HEADS: Record<PostKind, string> = { answer: "Answer", changes: "Changes requested", retry: "Try again" };

/** What a person posted from the web app, read back from the comment Autopilot's key wrote. */
export function readPost(body: string): { kind: PostKind; login: string; text: string } | null {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const head = WEB_POST_HEAD.exec(lines[0]?.trim() ?? "");
  if (!head) return null;
  const text = lines.slice(1).join("\n").trim();
  const kind = (Object.keys(POST_HEADS) as PostKind[]).find((each) => POST_HEADS[each] === head[1])!;
  return { kind, login: head[2]!, text: cut(text, THREAD_POST_MAX) };
}

function threadOf(issue: FeatureIssue, seen: readonly Seen[]): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  for (const { id, at, note, body } of seen) {
    if (note.kind === "planned") {
      const plan = planOf(body);
      entries.push({ id, kind: "plan", who: CLAUDE, text: plan.summary || note.headline, items: plan.parts, at });
    } else if (note.kind === "blocked" || note.kind === "no_plan") {
      const asked = questionsIn(body);
      if (asked.length > 0) {
        entries.push({ id, kind: "question", who: CLAUDE, text: "Claude needs answers to go on.", items: asked, at });
      }
    }
  }
  const notes = new Set(seen.map((entry) => entry.id));
  for (const comment of issue.comments) {
    if (notes.has(comment.id)) continue;
    if (comment.user?.me) {
      // Autopilot's own account: a person's post from the web app, or one of its notes.
      const over = startedOverBy(comment.body);
      if (over !== null) {
        entries.push({ id: comment.id, kind: "start_over", who: { kind: "person", name: over, avatarUrl: null }, text: "", items: [], at: comment.createdAt });
        continue;
      }
      const post = readPost(comment.body);
      if (post) {
        entries.push({
          id: comment.id,
          kind: post.kind,
          who: { kind: "person", name: post.login, avatarUrl: null },
          text: post.text,
          items: [],
          at: comment.createdAt,
        });
      }
      continue;
    }
    entries.push({
      id: comment.id,
      kind: "comment",
      who: { kind: "person", name: comment.user?.name ?? "An integration", avatarUrl: null },
      text: cut(comment.body, 2_000),
      items: [],
      at: comment.createdAt,
    });
  }
  return joinParts(entries.sort((a, b) => time(a.at) - time(b.at)));
}

/**
 * Whether `comment` is a later part of a request for changes posted as several, joining
 * `before`, the comment just before it, as the thread joins them (joinParts): both the web app's
 * "Changes requested" posts for the same person, written with Autopilot's own key, and this one
 * opening with the "More findings" line. A person's own comment joins nothing, whatever its
 * words. A run that adds to the pull request is given such a request whole (requestedChanges in
 * runs.ts).
 */
export function continuesRequest(comment: { mine: boolean; body: string }, before: { mine: boolean; body: string }): boolean {
  if (!comment.mine || !before.mine) return false;
  const part = readPost(comment.body);
  if (part?.kind !== "changes" || !REQUESTED_MORE.test(part.text)) return false;
  const first = readPost(before.body);
  return first?.kind === "changes" && first.login === part.login;
}

/**
 * One request for changes posted as several comments reads as one entry in the thread: a later
 * part ("More findings from the code review to fix, part 2 of 3:") joins the person's request
 * just before it.
 */
function joinParts(entries: ThreadEntry[]): ThreadEntry[] {
  const joined: ThreadEntry[] = [];
  for (const entry of entries) {
    const before = joined.at(-1);
    if (entry.kind === "changes" && REQUESTED_MORE.test(entry.text) && before?.kind === "changes" && before.who.name === entry.who.name) {
      joined[joined.length - 1] = { ...before, text: `${before.text}\n\n${entry.text}` };
      continue;
    }
    joined.push(entry);
  }
  return joined;
}

const OUTCOMES: Partial<Record<NoteKind, FeatureRun["outcome"]>> = {
  planned: "planned",
  no_plan: "stopped",
  pr_opened: "pull_request",
  no_changes: "no_changes",
  blocked: "stopped",
  timed_out: "timed_out",
  failed: "failed",
  stopped: "stopped",
  interrupted: "failed",
  worker_not_started: "failed",
  worker_quiet: "failed",
  pull_over: "stopped",
};

/**
 * Every run the notes tell of, newest first. `live`: the runs whose worker ECS has as starting
 * or running (live.ts), null when nobody can tell.
 */
export function runsOf(
  seen: readonly Seen[],
  title: string,
  nowMs: number,
  live: ReadonlySet<string> | null = null,
): FeatureRun[] {
  const runs = new Map<string, FeatureRun>();
  const pinned = mapTitleToRepo(title)?.target.key ?? null;
  let plan: RepoKey[] | undefined;
  for (const { at, note, body } of seen) {
    if (note.kind === "planned") plan = note.repos;
    if (note.kind === "plan_started" || note.kind === "started" || note.kind === "part_started") {
      runs.set(note.runId, {
        runId: note.runId,
        kind: note.kind === "plan_started" ? "plan" : "code",
        repo:
          note.kind === "part_started" ? (plan?.[(note.part ?? 1) - 1] ?? null) : note.kind === "started" ? pinned : null,
        ...(note.kind === "part_started" ? { part: note.part ?? 1 } : {}),
        startedAt: at,
        endedAt: null,
        outcome: "running",
      });
      continue;
    }
    const outcome = OUTCOMES[note.kind];
    if (note.state !== "ended" || !outcome) continue;
    const run = runs.get(note.runId) ?? {
      runId: note.runId,
      kind: note.kind === "planned" || note.kind === "no_plan" ? "plan" : "code",
      repo: null,
      startedAt: null,
      endedAt: null,
      outcome,
    };
    run.endedAt ??= at;
    run.outcome = outcome;
    // What its Claude Code used, from the note that ended it: the first that records any.
    run.usage ??= usageTotal(readUsageNote(body)) ?? undefined;
    // Stopped by itself, as its pull request was merged or closed on GitHub: the page says so.
    if (note.kind === "pull_over") run.why = pullOverWords({ state: note.over ?? null, by: mergedByIn(body) });
    runs.set(note.runId, run);
  }
  return [...runs.values()]
    .map((run) =>
      // A run with no ending goes on while its worker does: runs have no time limit. One whose
      // worker is gone without a word is over.
      run.outcome === "running" && goneWithoutWord(run.runId, time(run.startedAt), nowMs, live)
        ? { ...run, outcome: "failed" as const }
        : run,
    )
    .sort((a, b) => time(b.startedAt ?? b.endedAt) - time(a.startedAt ?? a.endedAt));
}

/** Why a ticket does not wait on a merge, in a few words. */
function notWaitingWords(row: TicketRow): string {
  switch (row.status) {
    case "agent_working":
    case "queued":
      return "Autopilot is still working on this ticket.";
    case "blocked":
    case "failed":
      return "Its last run stopped.";
    case "merged":
    case "done":
    case "cancelled":
      return "The ticket is closed.";
    default:
      return "It does not wait on a merge.";
  }
}

/**
 * The parts of the plan the ticket is on that ended without changing any files, counted from 0.
 * The notes are read as Home reads them (home.ts): a new request starts afresh, a plan names
 * the parts, and a part's run is known by the note that started it.
 */
function partsWithoutChanges(seen: readonly Seen[]): Set<number> {
  let plan: RepoKey[] | undefined;
  let partOf = new Map<string, number>();
  let ended = new Map<number, NoteKind>();
  for (const { note } of seen) {
    if (note.kind === "started" || note.kind === "plan_started" || note.kind === "planned") {
      plan = note.kind === "planned" ? note.repos : undefined;
      partOf = new Map();
      ended = new Map();
    } else if (note.kind === "part_started") {
      if (plan && note.of === plan.length && note.part !== undefined) partOf.set(note.runId, note.part);
    } else if (plan && (note.kind === "pr_opened" || note.kind === "no_changes")) {
      const part = partOf.get(note.runId);
      if (part !== undefined) ended.set(part, note.kind);
    }
  }
  return new Set([...ended].filter(([, kind]) => kind === "no_changes").map(([part]) => part - 1));
}

/** One part of a feature, as a merge sees it. */
export interface MergePart {
  repo: RepoKey;
  /** Where its pull request is. Unset without one, or for a repository Autopilot does not work on. */
  target?: RepoTarget;
  number: number | null;
  state: PullRef["state"] | null;
  /** Its run ended without changing any files: it has nothing to merge. */
  noChanges: boolean;
}

export interface MergeGate {
  /** Why nothing may be merged now. Null when the ticket waits on a merge and every part allows one. */
  refused: string | null;
  /** Every part, in the plan's order. */
  parts: MergePart[];
  /** The parts whose pull request is open, in the plan's order: what a merge of the feature names. */
  open: (MergePart & { target: RepoTarget; number: number })[];
  /** Every comment this app had written on the ticket when the gate was read: notes and posts. */
  own: string[];
  /** The ticket's key and its own words, as Linear has them: what a fix of a part's conflicts is told. */
  ticket: { key: string; title: string; description: string };
  /**
   * It may be merged only as a ticket whose last run, adding to one of its open pull requests,
   * stopped or failed (stoppedOnPull): a person decides on that, Autopilot never by itself.
   */
  afterStop?: boolean;
  /**
   * The ticket's last run was adding to one of its open pull requests and stopped or failed
   * (stoppedOnPull), whatever its row says: a person's Stop returns the ticket to ready to merge.
   * Autopilot never merges such a ticket by itself (auto-merge.ts); a person may.
   */
  lastRunStopped?: boolean;
  /** The ticket's runs since its newest start over, newest first, as gateFor read them. Left out by a page's gate. */
  runs?: FeatureRun[];
}

const ticketWords = (issue: FeatureIssue): MergeGate["ticket"] => ({
  key: issue.identifier,
  title: issue.title,
  description: issue.description,
});

export const partName = (part: Pick<MergePart, "repo" | "number">) => (part.number === null ? part.repo : `${part.repo} #${part.number}`);

/** Every comment this app wrote on the ticket: Autopilot's notes and the posts from the web app. */
const ownOf = (issue: FeatureIssue) => issue.comments.filter((comment) => comment.user?.me === true).map((comment) => comment.id);

/** Why nothing may be merged when the ticket has more comments than were read. */
const LONG_THREAD =
  "The ticket has more comments than Autopilot reads, so it cannot be sure of every part: merge on GitHub.";

/**
 * What any merge from the web app is checked against first, before its pull requests are: the
 * ticket is not cancelled in Linear and waits on a merge, its runs over, and every part of its
 * plan is merged, open, or ended without changes. Done is no bar: the row and card passed here
 * are the ticket as a merge sees it (see asMerging). A part closed without merging, or with no
 * pull request to be found, refuses it: the feature could not be merged whole. Home's card says
 * the same of a closed part while another is open (see pullsStanding), and is checked for here
 * before the card is. So does a ticket with more comments than were read refuse it, as its notes
 * may name parts that were not seen.
 */
function mergeGateOf(issue: FeatureIssue, row: TicketRow, gate: Gate | undefined, seen: readonly Seen[]): MergeGate {
  const empty = partsWithoutChanges(seen);
  const parts: MergePart[] = (row.parts ?? []).map((part, index) => ({
    repo: part.repo,
    target: part.pull ? targetOf(part.pull.repo) : undefined,
    number: part.pull?.number ?? null,
    state: part.pull?.state ?? null,
    noChanges: empty.has(index),
  }));
  const open = parts.filter(
    (part): part is MergePart & { target: RepoTarget; number: number } =>
      part.state === "open" && part.target !== undefined && part.number !== null,
  );
  const own = ownOf(issue);
  const ticket = ticketWords(issue);
  const refuse = (refused: string): MergeGate => ({ refused, parts, open, own, ticket });
  if (DROPPED.includes(issue.stateType)) return refuse("The ticket is closed in Linear.");
  if (issue.moreComments) return refuse(LONG_THREAD);
  const closed = parts.find((part) => part.state === "closed");
  if (closed && open.length > 0) return refuse(closedWords(closed));
  // The last run that was adding to an open pull request stopped or failed: the pull request stands
  // as it was, and may be merged as it stands, under every other rule.
  const stopped = stoppedOnPull(seen, parts) !== null;
  const afterStop = (row.status === "failed" || row.status === "blocked") && stopped;
  const waits = row.status === "needs_you" && gate?.kind === "ready_to_merge";
  if (!waits && !afterStop) return refuse(notWaitingWords(row));
  if (parts.length === 0) return refuse("Autopilot cannot tell which repositories the ticket is in.");
  for (const [index, part] of parts.entries()) {
    if (part.state === "merged") continue;
    if (part.state === "open") {
      if (!part.target) return refuse(`${partName(part)} is in a repository Autopilot does not merge in.`);
      continue;
    }
    if (part.state === "closed") return refuse(closedWords(part));
    if (!part.noChanges) {
      return refuse(`Part ${index + 1} of ${parts.length} (${part.repo}) has no pull request Autopilot can find.`);
    }
  }
  return { refused: null, parts, open, own, ticket, ...(waits ? {} : { afterStop: true }), ...(stopped ? { lastRunStopped: true } : {}) };
}

/**
 * The endings of a run that adds to an open pull request after which that pull request still
 * stands as it was, and may be merged as it stands: the run failed, ran out of time, was stopped,
 * or its worker was lost. One that stopped with Claude's questions waits on the answer instead.
 */
const STOPPED_ON_PULL: readonly NoteKind[] = ["failed", "timed_out", "stopped", "interrupted", "worker_quiet", "worker_not_started"];

/** The ticket's last run, when it was adding to a pull request of the ticket that is still open, and stopped or failed. */
export interface StoppedRun {
  /** Which part's pull request, counted from 0. */
  index: number;
  runId: string;
  /** When the run began, ISO 8601. */
  startedAt: string;
  /** The commit the pull request's branch was at when the run began, as its start note says. Null when it does not say. */
  sha: string | null;
}

/**
 * Whether the ticket's last run was adding to one of its pull requests that is still open, and
 * stopped or failed (STOPPED_ON_PULL): the pull request stands as it was, and may be merged as it
 * stands. Which pull request, by the run's start note (ADDS_LINE in messages.ts). A start note
 * from before that line names only the repository: then it is the pull request of that repository
 * that the notes named before the run began. Null otherwise.
 */
export function stoppedOnPull(seen: readonly Seen[], parts: readonly Pick<MergePart, "target" | "number" | "state">[]): StoppedRun | null {
  const last = standing(seen);
  if (!last || !STOPPED_ON_PULL.includes(last.note.kind)) return null;
  const { runId } = last.note;
  const start = seen.find((one) => one.note.runId === runId && one.note.state === "started");
  if (!start) return null;
  const adds = addsToIn(start.body);
  let pull: PullAsk | null = adds ? readPullLink(adds.url) : null;
  if (!adds) {
    // An older note: the newest pull request the notes named in its repository before the run.
    const repo = REPO_LINE.exec(start.body)?.[1]?.toLowerCase();
    for (const one of seen) {
      if (one === start) break;
      const named = one.note.kind === "pr_opened" ? readPullLink(one.note.prUrl) : null;
      if (named && `${named.owner}/${named.name}`.toLowerCase() === repo) pull = named;
    }
  }
  if (!pull) return null;
  const index = parts.findIndex(
    (part) =>
      part.state === "open" &&
      part.number === pull!.number &&
      part.target !== undefined &&
      part.target.owner.toLowerCase() === pull!.owner.toLowerCase() &&
      part.target.name.toLowerCase() === pull!.name.toLowerCase(),
  );
  return index === -1 ? null : { index, runId, startedAt: start.at, sha: adds?.sha ?? null };
}

/**
 * What the run that stopped was asked to do, in a few words for the merge confirm: what a person
 * sent from the web app just before it began, or else that it was to add to the pull request.
 */
export function askedOf(issue: FeatureIssue, startedAt: string): string {
  const before = Date.parse(startedAt);
  let asked: { kind: PostKind; text: string } | null = null;
  for (const comment of issue.comments) {
    if (comment.user?.me !== true || Date.parse(comment.createdAt) > before) continue;
    const post = readPost(comment.body);
    if (post) asked = post;
  }
  const quote = (text: string) => {
    // Its own last stop goes: the sentence it is put in ends with one.
    const line = text.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
    return line.length > 120 ? `"${line.slice(0, 119).trimEnd()}…"` : `"${line}"`;
  };
  if (asked?.kind === "changes") return asked.text ? `make these changes: ${quote(asked.text)}` : "make the changes asked for";
  if (asked?.kind === "retry") return asked.text ? `try again, with ${quote(asked.text)}` : "try again";
  if (asked?.kind === "answer") return "carry on with the answer to Claude's questions";
  return "add to the pull request";
}

const closedWords = (part: MergePart) =>
  `${partName(part)} was closed without merging, so the feature cannot be merged here as a whole.`;

/** What the merge gate says when GitHub did not answer for a part: it may answer a moment later. */
export const GATE_UNREAD = "GitHub could not be asked about every part just now.";

/** What a merge says of a part GitHub did not answer for: it may answer a moment later. */
export const GITHUB_UNREACHED = "GitHub could not be reached.";

/**
 * The merge gate for a ticket, read for a merge: the ticket from Linear, and every pull request
 * its notes name as GitHub has it this moment, never an answer kept from before. When GitHub
 * does not answer for one of them, the gate refuses. Null when the ticket is not one of
 * Autopilot's.
 */
export async function gateFor(deps: Deps, key: string, where: string): Promise<MergeGate | null> {
  const issue = await featureIssue(deps, key);
  if (!issue) return null;
  const board = boardIssueOf(issue);
  const pulls = new Map<string, PullState | null>();
  try {
    await Promise.all(
      pullsToAsk([board]).map(async (ask) => {
        pulls.set(pullKey(ask), await freshState(deps, ask.owner, ask.name, ask.number));
      }),
    );
  } catch (error) {
    deps.recent.note(where, `GitHub could not be asked about ${key}'s pull requests: ${safeReason(error)}`);
    return { refused: GATE_UNREAD, parts: [], open: [], own: [], ticket: ticketWords(issue) };
  }
  const live = await liveNow(deps);
  const { row, gate } = whereItStands(asMerging(board), pulls, deps.now(), live);
  if (!row) return null;
  const seen = notesOf(sinceStartedOver(board));
  return { ...mergeGateOf(issue, row, gate, seen), runs: runsOf(seen, issue.title, deps.now(), live) };
}

/**
 * The lease on the ticket's posts as a merge first saw it: its version, and the lease itself when
 * the merge holds it (Autopilot's own merge, auto-merge.ts). Undefined without a bucket.
 */
type PostsSeen = { etag: string | null; holding?: PostLease } | undefined;

/** What a press of Merge, or a post, is told while Autopilot merges the ticket by itself. */
export const AUTO_MERGING = "Autopilot is merging this ticket by itself. Look again in a moment.";

/**
 * The lease on the ticket's posts, read before the merge gate: a post on its way refuses the
 * merge, and its version is kept, to be read again just before each merge call. A merge that
 * holds the lease itself (`holding`) goes on it.
 */
async function postsBefore(deps: Deps, key: string, where: string, holding?: PostLease): Promise<{ refused: string } | { seen: PostsSeen }> {
  const writes = deps.ui.development.writes;
  if (!writes) return { seen: undefined };
  try {
    const lock = await readPostLock(deps, writes, key);
    if (holding) {
      if (lock?.etag !== holding.etag) return { refused: "Another post or merge took the ticket meanwhile." };
      return { seen: { etag: holding.etag, holding } };
    }
    if (lock?.merging) return { refused: AUTO_MERGING };
    if (lock?.held) return { refused: "A post to the ticket is on its way. Try again in a moment." };
    return { seen: { etag: lock?.etag ?? null } };
  } catch (error) {
    deps.recent.note(where, `the posts to ${key} could not be checked: ${safeReason(error)}`);
    return { refused: "Autopilot could not check the posts to the ticket just now." };
  }
}

/** What this app wrote on the ticket since the merge gate was read, in words. Null when nothing. */
function writtenSince(issue: FeatureIssue, own: readonly string[]): string | null {
  const before = new Set(own);
  const fresh = issue.comments.filter((comment) => comment.user?.me === true && !before.has(comment.id));
  if (fresh.length === 0) return null;
  const notes = fresh.map((comment) => (comment.body.startsWith(NOTE_MARKER) ? readNote(comment.body) : null));
  const posts = fresh.map((comment) => readPost(comment.body));
  if (notes.some((note) => note?.state === "started")) return "Autopilot started a new run on the ticket.";
  if (posts.some((post) => post?.kind === "changes")) return "Changes were asked for on the ticket since the merge was checked.";
  if (posts.some((post) => post?.kind === "answer")) return "Claude's questions were answered since the merge was checked.";
  if (notes.some((note) => note?.state === "ended")) return "A run on the ticket ended since the merge was checked.";
  return "Autopilot wrote on the ticket since the merge was checked.";
}

/**
 * Whether Linear still lets a merge go, read again just before the merge call, after the token
 * is made and GitHub's checks are done: the ticket is still one of Autopilot's, not cancelled or
 * marked a duplicate, and its comments are all read; this app wrote nothing on it since the gate
 * was read (no note of a run, no answer, no request for changes); and no post was sent to it
 * since, as the lease on its posts says. Null when it may go.
 */
async function linearAllows(
  deps: Deps,
  key: string,
  where: string,
  own: readonly string[],
  posts: PostsSeen,
): Promise<string | null> {
  let issue: FeatureIssue | null;
  try {
    issue = await featureIssue(deps, key);
  } catch (error) {
    deps.recent.note(where, `Linear could not be asked about ${key} again: ${safeReason(error)}`);
    return "Linear could not be asked about the ticket again.";
  }
  if (!issue) return "The ticket is no longer one of Autopilot's in Linear.";
  if (DROPPED.includes(issue.stateType)) return "The ticket is closed in Linear.";
  if (issue.moreComments) return LONG_THREAD;
  const written = writtenSince(issue, own);
  if (written) return written;
  const writes = deps.ui.development.writes;
  if (posts && writes) {
    // A merge that holds the lease must have enough of it left for the merge call.
    if (posts.holding && deps.now() > posts.holding.until - POST_MARGIN_MS) return "Autopilot's hold on the ticket ran short before the merge.";
    try {
      const lock = await readPostLock(deps, writes, key);
      if ((lock?.etag ?? null) !== posts.etag) return "A post was sent to the ticket since the merge was checked.";
    } catch (error) {
      deps.recent.note(where, `the posts to ${key} could not be checked again: ${safeReason(error)}`);
      return "Autopilot could not check the posts to the ticket just now.";
    }
  }
  return null;
}

/** A pull request's own merge gate. */
export interface SingleGate {
  /** Why it may not be merged by itself. Null when it may. */
  block: string | null;
  /** Linear, read again just before the merge call (see linearAllows). Null when it may still go. */
  again: () => Promise<string | null>;
}

/**
 * Whether one of Autopilot's pull requests may be merged by itself: its ticket passes the merge
 * gate, the pull request is one of its parts, and every part before it in the plan is merged.
 * The block is null when it may; otherwise why not, naming the part that has to go first.
 */
export async function singleMergeGate(
  deps: Deps,
  pull: Pick<PullDetail, "branch" | "title">,
  target: RepoTarget,
  number: number,
): Promise<SingleGate> {
  const where = "POST /api/pulls/merge";
  const refused = (block: string): SingleGate => ({ block, again: async () => block });
  const key = ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey);
  if (!key) return refused("Autopilot cannot tell which ticket it is for: merge it on GitHub.");
  // Before the gate: a post sent after this read shows in the lease's version.
  const posts = await postsBefore(deps, key, where);
  if ("refused" in posts) return refused(`${key}: ${posts.refused}`);
  const gate = await gateFor(deps, key, where);
  if (!gate) return refused(`${key} is not one of Autopilot's tickets in Linear: merge it on GitHub.`);
  if (gate.refused) return refused(`${key}: ${gate.refused}`);
  const index = gate.parts.findIndex((part) => part.target === target && part.number === number);
  if (index === -1) return refused(`It is not one of ${key}'s pull requests.`);
  const first = gate.parts.slice(0, index).find((part) => part.state === "open");
  if (first) return refused(`Merge ${partName(first)} first: it comes before this one in ${key}'s plan.`);
  return {
    block: null,
    again: async () => {
      const late = await linearAllows(deps, key, where, gate.own, posts.seen);
      return late && `${key}: ${late}`;
    },
  };
}

/**
 * Why the feature's open pull requests may not all be merged now, as a merge would check them;
 * null when they may. A pull request without checks counts as allowed here: the page then says
 * so before the merge, and the merge says it did.
 */
async function mergeWaitOf(
  deps: Deps,
  gate: MergeGate,
  details: ReadonlyMap<string, PullDetailFacts | null>,
  own: Own,
  fixing: ReadonlySet<string>,
  needs: ReadonlyMap<string, GitHubNeeds>,
): Promise<string | null> {
  if (gate.refused) return gate.refused;
  // GitHub's rules come before Autopilot's own, for every part. A part whose conflicts are being
  // fixed gets a new commit, merged with the base branch: its checks and how far behind it is are
  // that commit's to say.
  for (const part of gate.open) {
    const github = needs.get(detailKey(part));
    const holds = fixing.has(detailKey(part))
      ? github?.needs.find((need) => need.state === "missing" && need.kind !== "checks" && need.kind !== "behind")
      : github?.needs.find((need) => need.state === "missing");
    if (holds) return `${partName(part)}: ${holds.text}.`;
  }
  for (const part of gate.open) {
    const detail = details.get(detailKey(part)) ?? null;
    // Its conflicts are being fixed: a press joins the fix, and the merge after looks at the fix's commit.
    if (fixing.has(detailKey(part))) {
      const block = fixBlock(detail, own);
      if (block) return `${partName(part)}: ${block}`;
      continue;
    }
    // A check that failed does not hold the offer back: the person is told, and merges past it.
    const failedCheckIds = detail ? failedIds(detail) : [];
    const block = mergeBlock(detail, own, await runsWorkflowsOnChanges(deps, part.target.key), { noChecks: true, failedCheckIds });
    if (block) return `${partName(part)}: ${block}`;
  }
  return null;
}

const detailKey = (part: { target: RepoTarget; number: number }) =>
  `${part.target.owner}/${part.target.name}#${part.number}`.toLowerCase();

/**
 * What GitHub's merge rules need of each of the feature's open pull requests, by detailKey, as a
 * page reads them: kept a few seconds. One that could not be read at all is left out.
 */
async function openNeeds(
  deps: Deps,
  open: MergeGate["open"],
  details: ReadonlyMap<string, PullDetailFacts | null>,
  sure?: Set<string>,
): Promise<Map<string, GitHubNeeds>> {
  const found = new Map<string, GitHubNeeds>();
  await Promise.all(
    open.map(async (part) => {
      const detail = details.get(detailKey(part));
      if (!detail || detail.state !== "open") return;
      const read = await githubRead(deps, part.target, detail, false, "GET /api/features/:key").catch(() => undefined);
      if (!read) return;
      found.set(detailKey(part), read.needs);
      // Whether that is sure, for what the page says of Merge automatically.
      if (read.sure) sure?.add(detailKey(part));
    }),
  );
  return found;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * How a merge from the page goes for its reader in each repository of the feature's open pull
 * requests, by the repository's key (as-person.ts). One that cannot be read now is left out: the
 * page offers what it would, and the press asks again.
 */
async function actsOf(deps: Deps, reader: { id: number; login: string }, open: MergeGate["open"]): Promise<Map<string, "person" | "app" | ActAsWhy>> {
  const acts = new Map<string, "person" | "app" | ActAsWhy>();
  const targets = new Map(open.map((part) => [part.target.key, part.target] as const));
  for (const [repo, target] of targets) {
    try {
      acts.set(repo, await howActs(deps, reader, target));
    } catch (error) {
      deps.recent.note("GET /api/features/:key", `whether ${reader.login} may merge in ${target.name} could not be read: ${safeReason(error)}`);
    }
  }
  return acts;
}

/**
 * The question or plan the ticket's newest run waits on, read as its run page reads it (runs/
 * events.ts): while the run goes, or once it left the ask for later, when any answer starts the
 * ticket's next run with it, with the answer kept for it when that run did not start (`kept`).
 * Null when it waits on none, when the ask is another ticket's, and
 * when it cannot be read: that fails nothing, and the page goes without the card. `strict`: a read
 * that failed throws instead.
 */
export async function pendingOf(deps: Deps, key: string, runs: readonly FeatureRun[], strict = false): Promise<PendingAsk | null> {
  const sessions = deps.ui.runs.sessions ?? null;
  const newest = runs[0];
  if (!sessions || !newest) return null;
  // A page takes a read that failed as none; a merge nobody presses (`strict`, auto-merge.ts) is told it failed.
  const pending = strict ? await readShownPending(sessions, newest.runId) : await readShownPending(sessions, newest.runId).catch(() => null);
  if (pending === null || (pending.ticket !== undefined && pending.ticket !== key)) return null;
  return newest.outcome === "running" || pending.parkedAt !== undefined ? pending : null;
}

/**
 * Each row with the ticket's earlier pull requests in its repository: the ones its notes name
 * besides the row's own, oldest first, as GitHub has them. A ticket sent again after its pull
 * request was merged or closed works on a new branch with a new pull request (launch.ts), and
 * its page shows the ones before it too. One GitHub does not answer for is left out.
 */
async function withEarlier(deps: Deps, rows: FeatureRepoRow[], seen: readonly Seen[]): Promise<FeatureRepoRow[]> {
  const named: PullAsk[] = [];
  for (const { note } of seen) {
    const ask = note.kind === "pr_opened" ? readPullLink(note.prUrl) : null;
    if (ask && !named.some((one) => pullKey(one) === pullKey(ask))) named.push(ask);
  }
  const earlierOf = (row: FeatureRepoRow) =>
    named.filter((ask) => {
      const repo = repositories().find((target) => target.name.toLowerCase() === ask.name.toLowerCase())?.key;
      return repo === row.repo && !(row.pull && pullKey(ask) === `${row.pull.repo}#${row.pull.number}`.toLowerCase());
    });
  const wanted = rows.flatMap(earlierOf);
  if (wanted.length === 0) return rows;
  const states = await askGitHub(wanted, deps).catch(() => new Map<string, PullState | null>());
  return rows.map((row) => {
    const earlier = earlierOf(row).flatMap((ask) => {
      const pull = states.get(pullKey(ask));
      return pull ? [{ repo: `${ask.owner}/${ask.name}`, number: pull.number, url: pull.url, state: pull.state }] : [];
    });
    return earlier.length > 0 ? { ...row, earlier } : row;
  });
}

/**
 * GET /api/features/:key. The ticket's page: with `baseUrl`, where the function is called back,
 * reading it also starts the explanation of each pull request that has none (pageExplanations).
 */
export async function featureDetail(
  key: string,
  deps: Deps,
  baseUrl: string | null = null,
  reader?: { id: number; login: string },
): Promise<HttpResponse> {
  const read = await readFeatureDetail(key, deps, baseUrl, reader);
  return read.detail === null ? json(404, { error: "no such ticket" }) : json(200, read.detail);
}

/**
 * The ticket's page as featureDetail reads it, and the ticket as Linear gave it: a run's lookup of
 * another ticket reads the same (run-context.ts). `detail` is null for a ticket that is not
 * Autopilot's; `issue` too when the team has no such ticket. Without `baseUrl` nothing is started.
 */
export async function readFeatureDetail(
  key: string,
  deps: Deps,
  baseUrl: string | null = null,
  reader?: { id: number; login: string },
): Promise<{ issue: FeatureIssue | null; detail: FeatureDetail | null }> {
  if (!isTeamKey(deps, key)) return { issue: null, detail: null };
  const linearAt = deps.now();
  const issue = await featureIssue(deps, key);
  if (!issue) return { issue: null, detail: null };
  const board = boardIssueOf(issue);
  const [{ details, at: githubAt, found }, repos, tasks, fixes] = await Promise.all([
    detailsOf(deps, board, true),
    checkRepos(deps).catch(() => null),
    // Whether a run with no ending still goes: its worker task, as ECS has it (live.ts).
    deps.launcher.recentTasks().catch(() => null),
    // A fix of its merge conflicts under way makes it an agent's work, as on Home (fixing.ts).
    readFixes(deps, new Set([board.identifier])),
  ]);
  const live = liveRuns(tasks);
  const states = statesOf(details);
  const stands = whereItStands(board, states, deps.now(), live, found);
  const { gate, questions } = stands;
  if (!stands.row) return { issue, detail: null };
  // Held for the tickets that block it (held.ts): it waits, and a person may start it anyway.
  // With the blocks in Linear a person told it not to wait for (waits.ts).
  const heldWord =
    stands.row.status !== "agent_working"
      ? await Promise.all([readHeld(deps), readWaitsRecordOrUnknown(deps)]).then(([entries, kept]) => heldWords(entries, kept.tickets, kept.batches).get(stands.row!.key))
      : undefined;
  const fixedRow = rowWith(stands.row, fixes.get(stands.row.key));
  // A held ticket's parts say Held, as the rest of the page does.
  const row: TicketRow = heldWord ? { ...fixedRow, status: "queued", held: heldWord } : fixedRow;
  const parts = [...(row.parts ?? [])];
  // Every note, for the runs and pull requests the ticket ever had; where it stands now reads
  // those since its newest start over (sinceStartedOver), as Home does.
  const every = notesOf(board);
  const seen = notesOf(sinceStartedOver(board));
  // Autopilot's own pull requests, by their records (own-pulls.ts).
  const own = await ownPullsOf(deps, [...details.values()].filter((detail) => detail !== null));
  const rows = await withFindings(
    deps,
    parts.map((_, index) => repoRow(parts, index, row, details, own, repos)),
    (made) => withEarlier(deps, made, every),
  );

  // Every open pull request, in the plan's order, and only when each of them may be merged now.
  // A ticket that is Done is judged as a merge sees it: its other parts may still be merged.
  const toMerge = whereItStands(asMerging(board), states, deps.now(), live);
  const merging = mergeGateOf(issue, toMerge.row ?? row, toMerge.gate, seen);
  // The parts whose conflicts are being fixed now: a Merge press joins that fix (mergeFeature).
  const fixing = new Set(
    (fixes.get(stands.row.key) ?? []).filter((word) => word.state === "fixing").map((word) => `${word.repo}#${word.number}`.toLowerCase()),
  );
  // What GitHub's merge rules need of each open pull request: its reasons come first.
  const sureNeeds = new Set<string>();
  const needs = await openNeeds(deps, merging.open, details, sureNeeds);
  // How a merge from here goes for whoever reads the page: in their name, or why it cannot.
  const acts = reader ? await actsOf(deps, reader, merging.open) : new Map<string, "person" | "app" | ActAsWhy>();
  // Update branch, where GitHub needs one of Autopilot's own up to date: offered to a reader it acts as.
  const updatable = new Set(
    merging.open
      .filter((part) => {
        const detail = details.get(detailKey(part));
        const behind = needs.get(detailKey(part))?.needs.some((need) => need.kind === "behind" && need.state === "missing");
        return behind && detail && byAutopilot(detail, own) && detail.mergeable !== false && !fixing.has(detailKey(part)) && acts.get(part.target.key) === "person";
      })
      .map(detailKey),
  );
  for (const at of updatable) {
    const github = needs.get(at)!;
    // The button beside it says what to do: the line says only where it stands.
    needs.set(at, { ...github, needs: github.needs.map((need) => (need.kind === "behind" ? { ...need, text: need.text.replace(/: update the branch on GitHub$/, "") } : need)) });
  }
  const waitOf = merging.open.length === 0 ? null : await mergeWaitOf(deps, merging, details, own, fixing, needs);
  // Merge goes out in the reader's name: one Autopilot cannot act as is not offered it, and told why.
  const cannot = waitOf === null ? merging.open.map((part) => acts.get(part.target.key)).find((how) => how !== undefined && how !== "person" && how !== "app") : undefined;
  const wait = cannot ? MERGE_AS_WORDS[cannot] : waitOf;
  const stopped = gate && gate.kind === "blocked" && !heldWord ? gate.detail : null;
  // The last run was adding to a pull request that is still open, and stopped: Merge is on offer
  // all the same, and its confirm says what that run was asked and whether it pushed anything.
  const stoppedRun = merging.refused === null ? stoppedOnPull(seen, merging.parts) : null;
  const stoppedPart = stoppedRun ? merging.parts[stoppedRun.index] : undefined;
  const afterStop: StoppedOnPull | null =
    stoppedRun && stoppedPart?.target && stoppedPart.number !== null
      ? {
          repo: `${stoppedPart.target.owner}/${stoppedPart.target.name}`,
          number: stoppedPart.number,
          asked: askedOf(issue, stoppedRun.startedAt),
          pushed:
            stoppedRun.sha === null
              ? null
              : (details.get(detailKey({ target: stoppedPart.target, number: stoppedPart.number }))?.headSha ?? stoppedRun.sha) !== stoppedRun.sha,
        }
      : null;
  const last = standing(seen);
  const account = stopped !== null && last ? accountIn(last) || null : null;
  // Earlier runs stay listed after a start over; a question one of them left is not asked again.
  const runs = runsOf(every, issue.title, deps.now(), live);
  const sinceRuns = new Set(seen.map(({ note }) => note.runId));
  // The repositories a coding run of the ticket is at work in: it writes its own explanation.
  const atWork = new Set(runs.flatMap((run) => (run.kind === "code" && run.outcome === "running" && run.repo !== null ? [run.repo] : [])));
  const [pending, explanations] = await Promise.all([
    pendingOf(
      deps,
      row.key,
      runs.filter((run) => sinceRuns.has(run.runId)),
    ),
    pageExplanations({ key: row.key, issue }, pullsOf(parts, details), deps, { baseUrl, atWork }).catch((error: unknown) => {
      // The page goes without them, and says so.
      deps.recent.note("GET /api/features/:key", `the explanations could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
      return null;
    }),
  ]);
  // A ticket that stopped is the page's to start again or take off Autopilot, as a person would
  // with the label in Linear. One that is closed is left as it is.
  const halted =
    (row.status === "blocked" || row.status === "failed") &&
    hasLabel(issue) &&
    !DROPPED.includes(issue.stateType) &&
    issue.stateType !== "completed";
  // Start over is not for a ticket with a pull request open, its own or an earlier one: the page
  // says why in its place.
  const openOne = rows
    .flatMap((each) => [each.pull, ...(each.earlier ?? [])].flatMap((pull) => (pull?.state === "open" ? [`${each.repo} #${pull.number}`] : [])))
    .at(0);
  // A part being fixed is named at the commit read, without the checks of the commit the fix
  // replaces: the merge after looks at the fix's own, and joining the fix needs no commit.
  const unchecked = new Map(
    await Promise.all(
      merging.open
        .filter((part) => fixing.has(detailKey(part)))
        .map(async (part) => [detailKey(part), (await runsWorkflowsOnChanges(deps, part.target.key)) === false] as const),
    ),
  );
  const merge: MergeRequest[] =
    merging.open.length > 0 && wait === null
      ? merging.open.map((part) => {
          const detail = details.get(detailKey(part))!;
          if (fixing.has(detailKey(part))) {
            const named = { repo: `${part.target.owner}/${part.target.name}`, number: part.number, sha: detail.headSha };
            return unchecked.get(detailKey(part)) ? { ...named, noChecks: true } : named;
          }
          const failedChecks = failedNames(detail);
          const method = needs.get(detailKey(part))?.method;
          return {
            repo: `${part.target.owner}/${part.target.name}`,
            number: part.number,
            sha: detail.headSha,
            ...(detail.checks === "none" ? { noChecks: true } : {}),
            ...(failedChecks.length > 0 ? { failedChecks, failedCheckIds: failedIds(detail) } : {}),
            ...(method && method !== "merge" ? { method } : {}),
          };
        })
      : [];

  // Settings, Runs' "Merge automatically", while it is on and Merge feature may be pressed (by
  // whoever may merge here): whether Autopilot merges it by itself at its next look, or the one
  // thing that holds it (auto-merge.ts).
  const since = runs.filter((run) => sinceRuns.has(run.runId));
  const switched = merging.open.length > 0 && waitOf === null ? (await runAutoKeptNow(deps, "GET /api/features/:key")).autoMerge : null;
  const turnedOn = switched?.at ? Date.parse(switched.at) : Number.NaN;
  const autoMerge =
    switched?.on === true
      ? await autoMergeLine(
          deps,
          row.key,
          {
            refused: merging.refused,
            lastRunStopped: merging.lastRunStopped === true,
            // As the look reads it: a question that cannot be read is not taken as none.
            pending: await pendingOf(deps, row.key, since, true).then(
              (ask) => ask !== null,
              () => null,
            ),
            since: Number.isFinite(turnedOn) ? turnedOn : null,
            parts: await Promise.all(
              merging.open.map((part) =>
                pagePart(
                  deps,
                  { name: partName(part), target: part.target, number: part.number },
                  details.get(detailKey(part)) ?? null,
                  own,
                  needs.get(detailKey(part)),
                  sureNeeds.has(detailKey(part)),
                  fixing.has(detailKey(part)),
                  since,
                ),
              ),
            ),
          },
          merging.open,
          since,
        )
      : undefined;
  // The merges Autopilot made by itself: each merged row, and the thread, say so.
  const auto = await autoMergedIndex(deps);

  // Each region's time is the oldest read behind it: Linear's, GitHub's, Repo readiness's.
  const readiness = repos
    ? repos
        .filter((each) => parts.some((part) => part.repo === each.repo) && each.checkedAt !== null)
        .map((each) => Date.parse(each.checkedAt!))
        .filter((time) => !Number.isNaN(time))
    : [];
  const readinessAt = readiness.length > 0 ? Math.min(...readiness) : null;
  const oldest = Math.min(linearAt, githubAt ?? linearAt, readinessAt ?? linearAt);

  const detail: FeatureDetail = {
    key: row.key,
    title: row.title,
    url: row.url,
    status: heldWord ? "queued" : row.status,
    state: issue.stateName || null,
    ...(row.conflicts ? { conflicts: row.conflicts } : {}),
    ...(heldWord ? { held: heldWord } : {}),
    // Only when the gate lets them be merged: otherwise its refusal says why not.
    doneEarly: issue.stateType === "completed" && merging.open.length > 0 && merging.refused === null,
    longThread: issue.moreComments,
    // Each open pull request's row with what GitHub's merge rules need of it.
    repos: withAutoMerged({ parts: rows }, auto).parts.map((each) => {
      const at = each.pull?.state === "open" ? `${each.pull.repo}#${each.pull.number}`.toLowerCase() : null;
      const github = at === null ? undefined : needs.get(at);
      return { ...each, ...(github ? { github } : {}), ...(at !== null && updatable.has(at) ? { update: true as const } : {}) };
    }),
    // The reviews of its pull requests, made here or on GitHub alike, and the merges Autopilot made by itself.
    thread: [...withReviewEntries(threadOf(issue, every), details), ...autoMergedEntries(row.key, auto)].sort((a, b) => time(a.at) - time(b.at)),
    runs,
    questions,
    stopped,
    account,
    pending,
    explanations,
    afterStop,
    ...(autoMerge ? { autoMerge } : {}),
    can: {
      merge,
      // A ticket that stopped says why already, unless its pull request may be merged as it stands.
      mergeWait: merging.open.length > 0 && (stopped === null || afterStop !== null) ? wait : null,
      // A ticket with more comments than were read takes no post (see postToTicket).
      answer: questions.length > 0 && !issue.moreComments,
      // Done with a part open takes changes, when its parts may be merged: it is reopened first.
      requestChanges:
        merging.open.length > 0 &&
        row.status === "needs_you" &&
        !DROPPED.includes(issue.stateType) &&
        !issue.moreComments &&
        (issue.stateType !== "completed" || merging.refused === null),
      // Questions are answered instead: the answer starts it again. A ticket with more comments
      // than were read takes no post.
      retry: halted && !heldWord && questions.length === 0 && !issue.moreComments,
      drop: halted,
      // Questions waiting do not hold it: the ticket starts afresh without their answers.
      startOver: halted && !heldWord && !issue.moreComments && openOne === undefined,
      startOverWait: halted && !heldWord && !issue.moreComments && openOne !== undefined ? `${openOne} is open: merge or close it first.` : null,
      ...(cannot && cannot !== "no_access" ? { asYou: cannot } : {}),
    },
    ages: {
      linear: iso(linearAt),
      github: githubAt === null ? null : iso(githubAt),
      readiness: readinessAt === null ? null : iso(readinessAt),
    },
    generatedAt: iso(oldest),
  };
  return { issue, detail };
}

/** One of a ticket's pull requests, as Feature detail's row shows it, read in full. */
export interface FeaturePullRead {
  repo: RepoKey;
  /** owner/name, number, address and state, as the row has them. */
  pull: PullRef;
  detail: PullDetailFacts;
}

/**
 * A ticket's pull requests, the ones Feature detail's rows show, in their order, each read in
 * full: what Files changed and the explanations of the fix are about. A part with no pull
 * request, or one GitHub no longer has, is left out. Null when the team has no such ticket of
 * Autopilot's. Throws UpstreamError when Linear or GitHub cannot be asked.
 */
export async function featurePulls(
  key: string,
  deps: Deps,
): Promise<{ key: string; title: string; issue: FeatureIssue; pulls: FeaturePullRead[] } | null> {
  if (!isTeamKey(deps, key)) return null;
  const issue = await featureIssue(deps, key);
  if (!issue) return null;
  const board = boardIssueOf(issue);
  const { details, found } = await detailsOf(deps, board, true);
  const { row } = whereItStands(board, statesOf(details), deps.now(), null, found);
  if (!row) return null;
  return { key: row.key, title: row.title, issue, pulls: pullsOf(row.parts ?? [], details) };
}

/**
 * Every pull request of a ticket, as its page reads them: the ones its notes name, earlier ones
 * too, and the ones GitHub has under its key, each in full, by `owner/name#number`. Null when the
 * team has no such ticket of Autopilot's. Who reviews a ticket is read from these (team/reviewers.ts).
 * Throws UpstreamError when Linear or GitHub cannot be asked.
 */
export async function ticketPulls(key: string, deps: Deps): Promise<{ title: string; details: Map<string, PullDetailFacts | null> } | null> {
  if (!isTeamKey(deps, key)) return null;
  const issue = await featureIssue(deps, key);
  if (!issue) return null;
  const { details } = await detailsOf(deps, boardIssueOf(issue), true);
  return { title: issue.title, details };
}

/** The ticket's parts' pull requests, read in full, in the parts' order. One GitHub does not have is left out. */
function pullsOf(parts: readonly TicketPart[], details: ReadonlyMap<string, PullDetailFacts | null>): FeaturePullRead[] {
  return parts.flatMap((part): FeaturePullRead[] => {
    const detail = part.pull ? details.get(`${part.pull.repo}#${part.pull.number}`.toLowerCase()) : null;
    return part.pull && detail ? [{ repo: part.repo, pull: part.pull, detail }] : [];
  });
}

/**
 * GET /api/features/:key/files: what each of the ticket's pull requests changes, file by file,
 * for Feature detail's Files changed. The pull requests are the ones its rows show, in their
 * order; a head commit's changes are read from GitHub once (diff.ts). The pull requests are
 * read side by side: each is a request of its own to GitHub, and the browser waits 30 seconds
 * for them all. 502 names GitHub when one of them cannot be read, with what GitHub answered.
 */
export async function featureFiles(key: string, deps: Deps): Promise<HttpResponse> {
  const feature = await featurePulls(key, deps);
  if (!feature) return json(404, { error: "no such ticket" });
  let pulls: PullFiles[];
  try {
    pulls = await Promise.all(
      feature.pulls.map(async ({ repo, pull, detail }): Promise<PullFiles> => {
        const [owner = "", name = ""] = pull.repo.split("/");
        const changes = await pullChanges(deps, owner, name, detail.number, detail.headSha, diffBudgetFor(feature.pulls.length));
        // A push while the changes were read: they and their counts are the new head's.
        const head = changes.moved ?? detail;
        return {
          repo,
          pull: { repo: pull.repo, number: detail.number, url: detail.url, state: detail.state },
          headSha: head.headSha,
          files: head.files,
          additions: head.additions,
          deletions: head.deletions,
          changed: changes.files,
          tooLarge: changes.cut,
        };
      }),
    );
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }
  const files: FeatureFiles = { key: feature.key, title: feature.title, pulls, generatedAt: iso(deps.now()) };
  return json(200, files);
}

const SHA = /^[0-9a-f]{40}$/;

type Wanted = { repo: string; number: number; sha: string; noChecks: boolean; failedChecks: string[]; failedCheckIds: string[] };

/** The failed checks a merge names: a check's name or its id each, as GitHub gives it. */
const readFailedChecks = (value: unknown): string[] | null =>
  value === undefined
    ? []
    : Array.isArray(value) && value.length <= 50 && value.every((name) => typeof name === "string" && name.length > 0 && name.length <= 200)
      ? (value as string[])
      : null;

function readMerges(body: unknown): Wanted[] | null {
  const pulls = isRecord(body) && Array.isArray(body.pulls) ? body.pulls : null;
  if (!pulls || pulls.length === 0 || pulls.length > repositories().length) return null;
  const read = pulls.map((pull): Wanted | null =>
    isRecord(pull) &&
    typeof pull.repo === "string" &&
    targetOf(pull.repo) &&
    typeof pull.number === "number" &&
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    typeof pull.sha === "string" &&
    SHA.test(pull.sha) &&
    (pull.noChecks === undefined || typeof pull.noChecks === "boolean") &&
    readFailedChecks(pull.failedChecks) !== null &&
    readFailedChecks(pull.failedCheckIds) !== null
      ? {
          repo: pull.repo,
          number: pull.number,
          sha: pull.sha,
          noChecks: pull.noChecks === true,
          failedChecks: readFailedChecks(pull.failedChecks)!,
          failedCheckIds: readFailedChecks(pull.failedCheckIds)!,
        }
      : null,
  );
  return read.every((pull) => pull !== null) ? (read as Wanted[]) : null;
}

/** What a merge does about a pull request that conflicts with its base branch. */
export interface MergeOptions {
  /**
   * A person's press: a part that conflicts has its conflicts fixed first, by a task that calls
   * back at `baseUrl`, and the feature is merged by itself once they are (conflicts.ts). Left
   * out by that merge itself: it never starts another fix.
   */
  fix?: { baseUrl: string | null };
  /**
   * The merge that follows a fix of conflicts: who pressed Merge before the fix, kept as the one
   * who merged (insights-days.ts). Left out: `login` pressed it now.
   */
  pressedBy?: string;
  /**
   * Who pressed Merge, now or before the fix: it is merged in their name (as-person.ts). Left out:
   * `pressedBy`, or else `login`, with their number looked up.
   */
  presser?: Presser;
  /**
   * Autopilot merges by itself (Settings, Runs' "Merge automatically", auto-merge.ts), holding the
   * lease on the ticket's posts: nothing is pressed, `presser` is the person the run is for, and
   * the merge is kept as automatic. Never with `fix`: a conflict is a person's to look at.
   */
  auto?: {
    lease: PostLease;
    /**
     * The strict rule's own look at one part (auto-merge.ts), on what the merge has just read of
     * it, after a person's press would have found nothing in the way: why it waits, or null. So the
     * rule is met at the merge's moment, not only at the look's.
     */
    check(
      part: { target: RepoTarget; number: number },
      pull: FreshPull | null,
      own: Own,
      github: { needs: GitHubNeeds | undefined; sure: boolean },
      workflows: boolean | null,
      /** The ticket's runs, as the merge's own gate read them (MergeGate.runs). Null: not read. */
      runs: readonly FeatureRun[] | null,
    ): Promise<string | null>;
    /**
     * The last look, right before each merge request to GitHub, the token in hand (as-person.ts,
     * MergeHand): before each attempt, the one after a renewed token too. Why not to send it
     * after all, or null; then that part and the rest wait.
     */
    last(part: { target: RepoTarget; number: number }): Promise<string | null>;
  };
}

/** Why Autopilot does not merge by itself a ticket whose last run, adding to it, stopped (MergeGate.lastRunStopped). */
export const AFTER_STOP_WORDS = "The last run that was adding to it stopped: a person decides on it.";

/** Said when what tells whether Autopilot may merge in the person's name could not be read: tried again. */
export const PERMISSION_UNREAD = "Autopilot could not read your GitHub permission just now. Try again.";

/** What a merge GitHub refused means, in a few words. */
export function refusedWords(why: "moved" | "not_mergeable" | "not_found" | "refused", message: string): string {
  switch (why) {
    case "moved":
      return "It changed since this page read it. Look again before merging.";
    case "not_mergeable":
      return `GitHub cannot merge it: ${message}`;
    case "not_found":
      return "GitHub has no such pull request.";
    default:
      return `GitHub refused: ${message}`;
  }
}

/**
 * Why the next part of a feature merge may not go now that the one before it merged: the
 * ticket, read again with its parts as GitHub has them, no longer waits on a merge, or that part
 * is no longer one of its open pull requests. Null when it may go. Linear marking the ticket
 * Done as the first part merges does not stop it; cancelling it, or a new run, does.
 */
async function stillWaits(
  deps: Deps,
  key: string,
  where: string,
  part: { target: RepoTarget; number: number },
): Promise<string | null> {
  let gate: MergeGate | null;
  try {
    gate = await gateFor(deps, key, where);
  } catch (error) {
    deps.recent.note(where, `Linear could not be asked about ${key} again: ${safeReason(error)}`);
    return "Linear could not be asked about the ticket again.";
  }
  if (!gate) return "The ticket is no longer one of Autopilot's in Linear.";
  if (gate.refused) return gate.refused;
  const open = gate.open.some((each) => each.target === part.target && each.number === part.number);
  return open ? null : "It is no longer one of the feature's open pull requests.";
}

/**
 * POST /api/features/:key/merge: every open pull request of the feature, one after another, in
 * the plan's order. The merge gate comes first: the ticket must wait on a merge, and every part
 * of its plan allow one. The server decides what the set is; the page must name all of it, in
 * that order, with the commit it showed for each. Each is looked at again just before its
 * merge, as GitHub has it then (see mergeBlock and reportedBlock), and merged at that commit
 * with a token made for it; the first that may not be merged stops the rest. After each merge,
 * the ticket and its parts are read again before the next. Linear is read once more just before
 * each merge call, after its token and GitHub's look (see linearAllows): a cancel, a duplicate
 * or a new run since the gate was read stops it. Before any merge, every one is looked at, so
 * that a feature is not merged by halves when one part plainly cannot be.
 *
 * A part that conflicts with its base branch cannot be merged. On a person's press (`fix`), when
 * conflicts are all that is in the way, Autopilot starts fixing them instead and merges nothing
 * now: the result names them in `fixing`, and the feature is merged by itself once they are
 * fixed and the checks of the fix allow it, through this same function (conflicts.ts). The same
 * goes for a part GitHub refuses at the merge call because it conflicts. Without `fix`, a part
 * that conflicts is one that may not be merged, as any other.
 */
export async function mergeFeature(
  key: string,
  body: unknown,
  login: string,
  deps: Deps,
  options: MergeOptions = {},
): Promise<HttpResponse> {
  const where = `POST /api/features/${key}/merge`;
  if (!isTeamKey(deps, key)) return json(404, { error: "no such ticket" });
  const wanted = readMerges(body);
  if (!wanted) return json(400, { error: "name the pull requests to merge" });
  const claude = conflictsPick(body);
  if (options.fix && claude === null) return json(400, { error: "pick a model and an effort from the list" });
  if (options.fix && options.auto) return json(400, { error: "a merge by itself fixes no conflicts" });
  // Before the gate: a post sent after this read shows in the lease's version.
  const posts = await postsBefore(deps, key, where, options.auto?.lease);
  const gate = await gateFor(deps, key, where);
  if (!gate) return json(404, { error: "no such ticket" });
  const said = async (result: FeatureMergeResult) => {
    deps.webMemory.home = undefined;
    const merged = result.merged.map((pull) => `${pull.repo}#${pull.number}`).join(", ") || "nothing";
    const stopped = result.refused
      ? `; refused: ${result.refused}`
      : result.failed
        ? `; not ${result.failed.repo}#${result.failed.number}: ${result.failed.reason}`
        : "";
    const fixing = result.fixing?.length
      ? `; fixing the conflicts of ${result.fixing.map((pull) => `${pull.repo}#${pull.number}`).join(", ")} first`
      : "";
    deps.recent.note(where, `${login} merged ${merged}${stopped}${fixing}`);
    // The held tickets this one blocks are looked at in the next minute, not five (held.ts).
    if (result.merged.length > 0) await blockerMerged(deps, key);
    return json(200, result);
  };
  // Autopilot by itself merges no ticket whose last run stopped while adding to it: a person decides.
  const refused = "refused" in posts ? posts.refused : (gate.refused ?? (options.auto && gate.lastRunStopped ? AFTER_STOP_WORDS : null));
  if (refused) {
    const untried = wanted.map((pull) => ({ repo: pull.repo, number: pull.number }));
    return said({ merged: [], failed: null, untried, refused });
  }
  const seen = "seen" in posts ? posts.seen : undefined;
  if (gate.open.length === 0) return json(409, { error: "the feature has no open pull request" });
  const named =
    wanted.length === gate.open.length &&
    wanted.every((pull, index) => targetOf(pull.repo) === gate.open[index]!.target && pull.number === gate.open[index]!.number);
  if (!named) return json(409, { error: "name every open pull request of the feature, in the plan's order" });

  const presser: Presser = options.presser ?? { id: null, login: options.pressedBy ?? login };
  /** Autopilot's own, for one pull request as GitHub has it now: a record written a moment ago counts. */
  const ownFor = (pull: FreshPull | null) => ownPullsOf(deps, pull ? [pull] : [], true);
  const parts = await Promise.all(
    gate.open.map(async (part, index) => ({
      ...part,
      asked: { sha: wanted[index]!.sha, noChecks: wanted[index]!.noChecks, failedCheckIds: wanted[index]!.failedCheckIds },
      // The repository the pull request is in, whatever the plan says of it. Autopilot's own merge
      // takes only an answer read within its keep time.
      workflows: options.auto ? await runsWorkflowsNow(deps, part.target.key) : await runsWorkflowsOnChanges(deps, part.target.key),
      named: { repo: `${part.target.owner}/${part.target.name}`, number: part.number },
    })),
  );
  type Part = (typeof parts)[number];
  /** Whether the part's conflicts are being fixed now, by the fix's own record. */
  const fixingNow = async (part: Part): Promise<boolean> => {
    const objects = deps.ui.development.writes;
    if (!objects) return false;
    return await fixAtWork(deps, objects, part.target, part.number).catch((error: unknown) => {
      deps.recent.note(where, `the fix of ${part.target.name}#${part.number} could not be read: ${safeReason(error)}`);
      return false;
    });
  };
  /**
   * Why a part may not be merged now, and whether that is its conflicts with its base branch; and
   * how GitHub lets it be merged.
   */
  const lookAt = async (part: Part): Promise<{ block: string | null; conflict: boolean; method?: MergeMethod }> => {
    try {
      const pull = await freshPull(deps, part.target.owner, part.target.name, part.number, part.workflows !== false);
      const own = await ownFor(pull);
      // Said before its checks are: they are of a commit that the fix puts another on top of.
      if (pull?.mergeable === false && fixBlock(pull, own, part.asked.sha) === null) {
        return { block: CONFLICTS_BLOCK, conflict: true };
      }
      // A fix at work joins the press, whatever commit the page read: it may have pushed its own
      // already, and GitHub may not yet say whether the pull request merges.
      if (options.fix && pull && fixBlock(pull, own) === null && (await fixingNow(part))) {
        return { block: CONFLICTS_BLOCK, conflict: true };
      }
      // GitHub's rules, read afresh, before Autopilot's own: a failed required check is not merged
      // past, whatever the page showed. Autopilot's own merge asks for the branch's rules afresh too.
      const read = pull?.state === "open" ? await githubRead(deps, part.target, pull, true, where, options.auto !== undefined) : undefined;
      const github = read?.needs;
      const block =
        github?.blocks ??
        mergeBlock(pull, own, part.workflows, part.asked) ??
        (pull && reportedBlock(pull, part.workflows, deps.now(), part.asked.failedCheckIds.length)) ??
        (options.auto ? await options.auto.check(part, pull, own, { needs: github, sure: read?.sure === true }, part.workflows, gate.runs ?? null) : null);
      return { block, conflict: false, ...(github ? { method: github.method } : {}) };
    } catch (error) {
      deps.recent.note(where, `GitHub could not be asked about ${part.target.name}#${part.number}: ${safeReason(error)}`);
      return { block: GITHUB_UNREACHED, conflict: false };
    }
  };

  const result: FeatureMergeResult = { merged: [], failed: null, untried: [], refused: null };
  /**
   * Starts the fix of each part that conflicts, with the merge of the feature to follow it:
   * what the press named is kept with the fix. The first that cannot be started is the part
   * that failed, and says why.
   */
  const fixFirst = async (conflicted: readonly Part[]): Promise<void> => {
    const objects = deps.ui.development.writes;
    const baseUrl = options.fix?.baseUrl ?? null;
    const pressed: MergeRequest[] = wanted.map((pull) => ({
      repo: pull.repo,
      number: pull.number,
      sha: pull.sha,
      ...(pull.noChecks ? { noChecks: true } : {}),
      ...(pull.failedChecks.length > 0 ? { failedChecks: pull.failedChecks } : {}),
      ...(pull.failedCheckIds.length > 0 ? { failedCheckIds: pull.failedCheckIds } : {}),
    }));
    const fixing: { repo: string; number: number }[] = [];
    for (const part of conflicted) {
      const start =
        !objects || !claude
          ? { started: false as const, why: `${CONFLICTS_NO_BUCKET}.` }
          : !baseUrl
            ? { started: false as const, why: "This function cannot tell its own address." }
            : await startFix(deps, objects, {
                target: part.target,
                number: part.number,
                headSha: part.asked.sha,
                by: login,
                claude,
                ticket: ticketFor(gate.ticket.key, gate.ticket),
                merge: { by: presser.login, ...(presser.id !== null ? { byId: presser.id } : {}), pulls: pressed },
                baseUrl,
              });
      if (!start.started) {
        result.failed = { ...part.named, reason: `${CONFLICTS_BLOCK} Autopilot could not start fixing them: ${start.why}`, conflict: true };
        break;
      }
      fixing.push(part.named);
    }
    if (fixing.length > 0) result.fixing = fixing;
  };
  /** Whether a merge GitHub refused was refused for conflicts, on a pull request whose conflicts Autopilot may fix. */
  const conflictsNow = async (part: Part, message: string): Promise<boolean> => {
    try {
      const pull = await freshPull(deps, part.target.owner, part.target.name, part.number);
      if (!pull || fixBlock(pull, await ownFor(pull), part.asked.sha) !== null) return false;
      return pull.mergeable === false || /merge conflict/i.test(message);
    } catch {
      return false;
    }
  };

  const conflicted: Part[] = [];
  for (const part of parts) {
    const look = await lookAt(part);
    if (look.conflict && options.fix) {
      conflicted.push(part);
      continue;
    }
    if (look.block) {
      result.failed = { ...part.named, reason: look.block, ...(look.conflict ? { conflict: true } : {}) };
      result.untried = parts.filter((other) => other !== part).map((other) => other.named);
      return said(result);
    }
  }
  // In whose name each is merged: the person who pressed, never the App's for them (as-person.ts).
  // Asked of every part before anything is fixed or merged, so that no feature is merged by halves.
  const hands = new Map<Part, MergeHand>();
  for (const part of parts) {
    let hand: MergeHand | { why: ActAsWhy };
    try {
      hand = await mergeHand(deps, presser, part.target);
    } catch (error) {
      deps.recent.note(where, `whether ${presser.login} may merge ${part.target.name}#${part.number} could not be read: ${safeReason(error)}`);
      hand = { why: "not_connected" };
      result.failed = { ...part.named, reason: PERMISSION_UNREAD };
    }
    if ("why" in hand) {
      result.failed ??= { ...part.named, reason: MERGE_AS_WORDS[hand.why] };
      result.untried = parts.filter((other) => other !== part).map((other) => other.named);
      return said(result);
    }
    hands.set(part, hand);
  }
  if (conflicted.length > 0) {
    // Conflicts are all that is in the way: they are fixed first, and nothing is merged now.
    await fixFirst(conflicted);
    const held = [...(result.fixing ?? []), ...(result.failed ? [result.failed] : [])];
    result.untried = parts
      .filter((part) => !held.some((pull) => pull.repo === part.named.repo && pull.number === part.named.number))
      .map((part) => part.named);
    return said(result);
  }
  for (const part of parts) {
    if (result.failed || result.fixing) {
      result.untried.push(part.named);
      continue;
    }
    // After a merge, the ticket is read again: it may have stopped waiting on a merge meanwhile.
    if (result.merged.length > 0) {
      const stop = await stillWaits(deps, key, where, part);
      if (stop) {
        result.failed = { ...part.named, reason: stop };
        continue;
      }
    }
    // Looked at again: the merge before it took a moment, and anything may have changed.
    const look = await lookAt(part);
    if (look.conflict && options.fix) {
      await fixFirst([part]);
      continue;
    }
    if (look.block) {
      result.failed = { ...part.named, reason: look.block, ...(look.conflict ? { conflict: true } : {}) };
      continue;
    }
    let merge: Awaited<ReturnType<MergeHand["ready"]>>;
    try {
      // Only now is a token made that can merge, where the App's own merges.
      merge = await hands.get(part)!.ready();
    } catch (error) {
      deps.recent.note(where, `GitHub failed: ${safeReason(error)}`);
      result.failed = { ...part.named, reason: GITHUB_UNREACHED };
      continue;
    }
    // Linear last, just before the merge call: nothing is read after it but, for Autopilot's own
    // merge, its last look, right before each request (auto-merge.ts).
    const late = await linearAllows(deps, key, where, gate.own, seen);
    if (late) {
      result.failed = { ...part.named, reason: late };
      continue;
    }
    const auto = options.auto;
    const guard = auto
      ? async () => {
          const why = await auto.last(part);
          if (why) throw new MergeStopped(why);
        }
      : undefined;
    try {
      // At the commit the page showed: one pushed since is refused.
      // As GitHub allows it: a merge commit, as before, unless the repository allows none.
      const outcome = await merge(part.number, part.asked.sha, look.method, guard);
      if (outcome.merged) {
        result.merged.push(part.named);
        // Who pressed Merge is kept for Insights: GitHub names them too, or the App's bot where it merged.
        await keepMerge(deps, {
          owner: part.target.owner,
          name: part.target.name,
          number: part.number,
          ticket: key,
          by: presser.login,
          how: options.auto ? "auto" : options.pressedBy === undefined ? "autopilot" : "after_fix",
          sha: outcome.sha,
        });
      }
      else if (outcome.why === "not_mergeable" && (await conflictsNow(part, outcome.message))) {
        // GitHub found the conflict only at the merge: it is fixed first, as one seen before it.
        if (options.fix) await fixFirst([part]);
        else result.failed = { ...part.named, reason: CONFLICTS_BLOCK, conflict: true };
      } else result.failed = { ...part.named, reason: outcome.why === "as_you" ? outcome.message : refusedWords(outcome.why, outcome.message) };
    } catch (error) {
      if (error instanceof MergeStopped) result.failed = { ...part.named, reason: error.reason };
      else {
        deps.recent.note(where, `GitHub failed: ${safeReason(error)}`);
        result.failed = { ...part.named, reason: GITHUB_UNREACHED };
      }
    }
    forgetPull(deps, part.target.owner, part.target.name, part.number);
  }
  return said(result);
}

const day = (nowMs: number) => new Date(nowMs).toISOString().slice(0, 10);

/** A post's key, as the page makes one for each post. */
const POST_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The id a post's comment has in Linear: a UUID (version 4, as Linear takes them) made from the
 * page's key. The same post sent again names the same comment, and Linear keeps one.
 */
export function postId(kind: SendKind, issueId: string, key: string): string {
  const bytes = createHash("sha256").update(`autopilot ${kind} ${issueId} ${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** A post's refusals of its own, in the server's words. The page has words of its own for each. */
export const POST_NO_BUCKET = "Autopilot has no bucket to keep track of posts yet";
export const POST_BUSY = "another post to this ticket is on its way";
export const POST_STOPPED = "the post stopped partway: send it again";
export const POST_LONG_THREAD = "the ticket has more comments than Autopilot reads";
export const POST_NOT_WAITING = "the feature does not wait on a merge";
export const POST_NOT_STOPPED = "the ticket has not stopped";
/** Request changes named a finding that is not open on the ticket's open pull requests: the page is older than the review. */
export const POST_REVIEW_CHANGED = "the code review has changed";
export const POST_QUESTIONS_WAIT = "questions are waiting for an answer";
/** Start over refused: it holds, for the tickets that block it, until a person starts it anyway. */
export const POST_HELD = "the ticket is held";
/**
 * Start over is not offered while one of the ticket's pull requests is open: the page says this in
 * its place, and the API refuses it in these words.
 */
export const START_OVER_PULL_OPEN = "a pull request of this ticket is open: merge or close it first";

/** The heading of what a person said as they had a ticket that stopped tried again. */
export const RETRY_HEADING = "## Before trying again";

/**
 * Whether a run took up a label put on after a point: a run started since, or one ended that was
 * not known before it (its start note may not have been written). A note saying why a run did
 * not start is no proof, nor is a late word on a run known before. The point is a note, when it
 * is still there, else a time.
 */
function answeredAfter(seen: readonly Seen[], after: { note: string | null; at: string }): boolean {
  const from = after.note === null ? -1 : seen.findIndex((each) => each.id === after.note);
  const before = from === -1 ? seen.filter((each) => time(each.at) <= time(after.at)) : seen.slice(0, from + 1);
  const later = from === -1 ? seen.filter((each) => time(each.at) > time(after.at)) : seen.slice(from + 1);
  const known = new Set(before.map(({ note }) => note.runId));
  return later.some(({ note }) => note.state === "started" || (note.state === "ended" && !known.has(note.runId)));
}

/** What a person sent, read and checked. */
interface Posting {
  kind: SendKind;
  key: string;
  text: string;
  postKey: string;
  login: string;
  where: string;
  /** Request changes: the code review's findings the person ticked, by pull request and id. */
  asked: RequestedFindings[];
}

/**
 * POST /api/features/:key/answer and /request-changes. What a person writes goes to the ticket
 * where the next run reads it, and the label is taken off and put back, as a person would do
 * it, so the run starts again.
 *
 * - An answer goes into the description: a run that starts afresh reads the title and the
 *   description. A comment says it in the thread too.
 * - Changes go in a comment: the run that carries on in the open pull request reads people's
 *   comments made since the pull request opened.
 *
 * A post may be sent again, after a failure or by a second click, and must not do anything
 * twice (see posts.ts). One post to a ticket runs at a time, under a lease. Each step is kept in
 * the post's record as it is done, and a post sent again does only what is left. The comment
 * has an id made from the post's key, and is looked up by it. The label is the one step that
 * cannot be told from Linear afterwards, so the record notes when it began to move it: if the
 * send stopped there, Autopilot's answer to the label since then shows that it moved. Without
 * one, a send within Autopilot's startup window says it is starting and changes nothing; after
 * it, the label is moved again.
 *
 * Changes may go to a ticket Linear has as Done while a part of it is still open: Linear's merge
 * automation marks a ticket Done when its first pull request merges. The ticket is moved back
 * to the team's started state first, its state read again just before, then the comment is
 * posted, then the label moved: each only once the one before it is done. Cancelled and
 * duplicate tickets take nothing, nor does a Done one with nothing left open, nor one with more
 * comments than Autopilot reads: where it stands is not known.
 */
export async function postToTicket(
  kind: SendKind,
  key: string,
  body: unknown,
  login: string,
  deps: Deps,
): Promise<HttpResponse> {
  const route = { answer: "answer", changes: "request-changes", retry: "retry", start_over: "start-over" } as const;
  const where = `POST /api/features/${key}/${route[kind]}`;
  if (!isTeamKey(deps, key)) return json(404, { error: "no such ticket" });
  // Start over takes no words: the run reads the ticket as it is.
  const text = kind !== "start_over" && isRecord(body) && typeof body.text === "string" ? body.text.replace(/\r\n?/g, "\n").trim() : "";
  // Only a request for changes sends findings back: by their ids, never their words.
  const asked = kind === "changes" && isRecord(body) && body.findings !== undefined ? readRequestedFindings(body.findings) : [];
  if (asked === null) return json(400, { error: "send the findings by pull request and id" });
  // Trying again may say nothing, and so may changes that send findings.
  if ((text === "" && kind !== "retry" && kind !== "start_over" && asked.length === 0) || text.length > THREAD_POST_MAX) {
    return json(400, { error: "say it in 1 to 4000 characters" });
  }
  const postKey = isRecord(body) && typeof body.key === "string" ? body.key : "";
  if (!POST_KEY.test(postKey)) return json(400, { error: "send the post's key" });

  // While paused, the label would start nothing. Better to say so before Linear is changed.
  try {
    if ((await readPause(deps.ui.store)).paused) return json(409, { error: "Autopilot is paused" });
  } catch (error) {
    deps.recent.note(where, `the pause switch could not be read: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }

  const writes = deps.ui.development.writes;
  if (!writes) return json(409, { error: POST_NO_BUCKET });
  let lease: PostLease | null;
  try {
    lease = await takePostLease(deps, writes, key);
  } catch (error) {
    deps.recent.note(where, `the lease on ${key}'s posts could not be taken: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!lease) return json(409, { error: POST_BUSY });
  try {
    return await post({ kind, key, text, postKey, login, where, asked }, deps, writes, lease);
  } catch (error) {
    if (!(error instanceof PostLeaseLost)) throw error;
    deps.recent.note(where, `${login}'s post to ${key} stopped partway: its lease ran short`);
    return json(409, { error: POST_STOPPED });
  } finally {
    await releasePostLease(deps, writes, lease);
  }
}

/** A step in Linear: its failure is Linear's. */
const inLinear = <T>(work: () => Promise<T>): Promise<T> =>
  work().catch((error: unknown) => {
    throw error instanceof UpstreamError || error instanceof PostLeaseLost ? error : new UpstreamError("Linear", error);
  });

/** A step on GitHub: its failure is GitHub's. */
const inGitHub = <T>(work: () => Promise<T>): Promise<T> =>
  work().catch((error: unknown) => {
    throw error instanceof UpstreamError || error instanceof PostLeaseLost ? error : new UpstreamError("GitHub", error);
  });

/**
 * Whether a pull request the ticket's notes ever named is open: an earlier one too, from before
 * a start over or in a repository its newest run did not work in.
 */
async function earlierOpen(deps: Deps, board: BoardIssue): Promise<boolean> {
  const named = new Map<string, PullAsk>();
  for (const { note } of notesOf(board)) {
    const ask = note.kind === "pr_opened" ? readPullLink(note.prUrl) : null;
    if (ask) named.set(pullKey(ask), ask);
  }
  if (named.size === 0) return false;
  const states = await askGitHub([...named.values()], deps);
  return [...states.values()].some((pull) => pull?.state === "open");
}

/** A step in the bucket: its failure is AWS's. */
const inBucket = <T>(work: () => Promise<T>): Promise<T> =>
  work().catch((error: unknown) => {
    throw error instanceof PostLeaseLost ? error : new UpstreamError("AWS", error);
  });

/** The post, under the lease on the ticket's posts. */
async function post(sent: Posting, deps: Deps, writes: ConditionalObjects, lease: PostLease): Promise<HttpResponse> {
  const { kind, key, text, postKey, login, where, asked } = sent;
  // Read under the lease: a send before this one has finished with it.
  const issue = await featureIssue(deps, key);
  if (!issue) return json(404, { error: "no such ticket" });
  const kept = await inBucket(() => readPostRecord(writes, issue.id, kind, postKey));
  // A request for changes that left ticked findings behind says how many on every answer to the
  // press, a send again's included: its record keeps the number with its texts.
  const posted = (starting: boolean, again: string, left = kept.record?.left ?? 0) => {
    deps.webMemory.home = undefined;
    const did = { answer: "answered", changes: "asked for changes on", retry: "had Autopilot try again on", start_over: "started over" }[kind];
    deps.recent.note(where, `${login} ${did} ${key}${again}`);
    const behind = left > 0 ? { left } : {};
    return json(200, starting ? { ok: true, restarted: false, starting: true, ...behind } : { ok: true, restarted: true, ...behind });
  };
  // Every step went through when it was sent before: nothing is done again.
  if (kept.record?.cycled) return posted(false, " (sent again: done before)");
  // The notes are what tell where the ticket stands, and whether Autopilot answered the label.
  if (issue.moreComments) return json(409, { error: POST_LONG_THREAD });

  const own = await inLinear(() => deps.ui.development.linear());
  const board = boardIssueOf(issue);
  const seen = notesOf(board);
  const lastNote = seen.at(-1)?.id ?? null;
  const label = labelOf(issue);
  const commentId = postId(kind, issue.id, postKey);
  // Looked up by its id: it may be past the comments Linear gives with the ticket.
  const found = await inLinear(() => own.comment(commentId, issue.id));
  // A start over whose note is there with nothing after it, from a press before this one whose
  // label did not move: the note is not written twice.
  const overAlready = kind === "start_over" && sinceStartedOver(board) !== board && sinceStartedOver(board).notes.length === 0;
  // That newest start over is this very press's, written by it before.
  const ownOver =
    overAlready &&
    [...board.notes].sort((a, b) => time(a.createdAt) - time(b.createdAt)).findLast((note) => startedOverBy(note.body) !== null)?.id === commentId;
  const there = found !== null && found.issueId === issue.id;
  const commented = there || overAlready;

  // An earlier send may have moved the label: it began to, by its record, or (a post sent before
  // records were kept) its comment is there. Autopilot answers the label within seconds.
  const cycling = kept.record?.cycling ?? null;
  if (cycling || (kept.record === null && there)) {
    const answered = answeredAfter(seen, cycling ? { note: cycling.lastNote, at: cycling.at } : { note: null, at: found!.createdAt });
    if (answered) {
      const record = kept.record ?? { v: 1 as const, started: iso(deps.now()) };
      await inBucket(() => writePostRecord(deps, writes, lease, kept, { ...record, cycled: iso(deps.now()) }));
      return posted(false, " (sent again: Autopilot had answered)");
    }
    const began = cycling ? time(cycling.at) : time(found!.createdAt);
    // On, and Autopilot may still be starting: nothing is done again yet.
    if (label && deps.now() - began < STARTUP_MS) return posted(true, " (sent again: starting)");
    // Off and not back on, or on with no answer for too long: it is moved below, after the
    // same checks as a first send.
  }

  const done = issue.stateType === "completed";
  // Only changes reopen a ticket that is Done.
  if (DROPPED.includes(issue.stateType) || (done && kind !== "changes")) {
    return json(409, { error: "the ticket is closed" });
  }
  // Judged as a merge would judge it: Linear's Done does not hide a run going (see asMerging).
  const { row, questions } = whereItStands(
    asMerging(board),
    statesOf((await detailsOf(deps, board)).details),
    deps.now(),
    await liveNow(deps),
  );
  if (!row) return json(404, { error: "no such ticket" });
  // Started over, and its label did not go back on: it reads as sent, and nothing is starting it.
  // Pressed again, the label is moved, and its note is not written twice. The same press finds
  // its own note the newest thing on the ticket, label on or off: it would not come off, or its
  // record says when this press moved it and Autopilot has not answered since (above).
  const relabel = overAlready && row.status === "queued" && (!label || ownOver);
  if ((row.status === "agent_working" || row.status === "queued") && !relabel) {
    return json(409, { error: "Autopilot is working on this ticket" });
  }
  const open = (row.parts ?? []).some((part) => part.pull?.state === "open");
  if (kind === "answer" && questions.length === 0) return json(409, { error: "no questions are waiting" });
  if (kind === "retry" && row.status !== "blocked" && row.status !== "failed") return json(409, { error: POST_NOT_STOPPED });
  if (kind === "retry" && questions.length > 0) return json(409, { error: POST_QUESTIONS_WAIT });
  if (kind === "start_over") {
    if (row.status !== "blocked" && row.status !== "failed" && !relabel) return json(409, { error: POST_NOT_STOPPED });
    if (heldWords(await inBucket(() => readHeld(deps))).has(row.key)) return json(409, { error: POST_HELD });
    if (open || (await inGitHub(() => earlierOpen(deps, board)))) return json(409, { error: START_OVER_PULL_OPEN });
  }
  if (kind === "changes" && (row.status !== "needs_you" || !open)) {
    // Open but not waiting on a merge: a part was closed without merging, so it cannot be
    // merged as a whole (see mergeGateOf).
    const why = done ? "the ticket is closed" : open ? POST_NOT_WAITING : "the feature has no open pull request";
    return json(409, { error: why });
  }

  // The findings ticked, written from Autopilot's own record of each review, before anything is
  // written: a page older than the review sends nothing. They may take several comments. A send
  // again posts the very comments its record kept, whatever the review says by then; one whose
  // first comment is there and that kept none has nothing more to post.
  let texts = [text];
  let left = 0;
  if (asked.length > 0) {
    if (kept.record?.texts) {
      texts = kept.record.texts;
      left = kept.record.left ?? 0;
    } else if (!commented) {
      const open = (row.parts ?? []).flatMap((part) => (part.pull ? [part.pull] : []));
      const wrote = await inBucket(() => requestedFromReviews(deps, open, text, asked));
      if ("stale" in wrote) return json(409, { error: POST_REVIEW_CHANGED });
      texts = wrote.parts;
      left = wrote.left;
    }
  }

  let record: PostRecord = kept.record ?? { v: 1, started: iso(deps.now()) };
  const step = async (change: Partial<PostRecord>) => {
    record = { ...record, ...change };
    await inBucket(() => writePostRecord(deps, writes, lease, kept, record));
  };
  // The record is there before anything is written to Linear.
  if (kept.record === null) await step({});
  if (asked.length > 0 && !record.texts && !commented) await step({ texts, ...(left > 0 ? { left } : {}) });
  /** Before each write to Linear: this send still holds the lease, with enough of it left. */
  const hold = () => inBucket(() => holdPostLease(deps, writes, lease));
  /**
   * Adds a section at the end of the description as Linear has it now, read again just before
   * the write: what someone wrote there while GitHub and the rest were read is kept. Linear has
   * no write-if-unchanged, so this leaves one round trip, not seconds. Nothing is written when
   * the description already holds `already`, nor when it cannot be read. True when Linear has
   * no such ticket any more.
   */
  const addToDescription = async (section: string, already: string): Promise<boolean> => {
    await hold();
    const now = await inLinear(() => own.descriptionOf(issue.id));
    if (now === null) return true;
    if (now.includes(already)) return false;
    await inLinear(() => own.setDescription(issue.id, now.trim() === "" ? section : `${now.trimEnd()}\n\n${section}`));
    return false;
  };

  // Read again just before the first write: the ticket may have been cancelled, marked a
  // duplicate or marked Done while GitHub was read. A Done one is read again by its move.
  const state = done ? "completed" : await inLinear(() => own.stateOf(issue.id));
  if (state === null) return json(404, { error: "no such ticket" });
  if (DROPPED.includes(state) || (state === "completed" && kind !== "changes")) {
    return json(409, { error: "the ticket is closed" });
  }
  // Done, as Linear's merge automation left it: back to work before anything is written, so the
  // run that follows takes it up. One cancelled before or as it moves is not reopened.
  if (state === "completed") {
    await hold();
    try {
      await own.reopen(issue.id);
    } catch (error) {
      if (error instanceof TicketClosed) return json(409, { error: "the ticket is closed" });
      throw new UpstreamError("Linear", error);
    }
    await step({ reopened: iso(deps.now()) });
  }
  if (kind === "answer") {
    const asked = ["Claude asked:", "", ...questions.map((question) => `- ${question}`), "", "Answer:", "", text].join("\n");
    // A run counts the answers by this heading: see answersIn in core.
    const section = [ANSWERS_HEADING, "", `From ${login}, in Autopilot, ${day(deps.now())}. ${asked}`].join("\n");
    // Written once: by an earlier send, whose comment comes only after it, or the description
    // holds it already. A new answer to new questions is written, whatever its words.
    if (!record.described && !commented && !issue.description.includes(asked)) {
      if (await addToDescription(section, asked)) return json(404, { error: "no such ticket" });
    }
    if (!record.described) await step({ described: iso(deps.now()) });
  }
  // Words sent with trying again go into the description too: the run that starts reads it, and
  // nothing else of the send reaches it. Dated from the send's first try, so a send again whose
  // write got there before its record did finds the very same section there.
  if (kind === "retry" && text !== "") {
    const section = [RETRY_HEADING, "", `From ${login}, in Autopilot, ${day(time(record.started))}:`, "", text].join("\n");
    if (!record.described && !commented) {
      if (await addToDescription(section, section)) return json(404, { error: "no such ticket" });
    }
    if (!record.described) await step({ described: iso(deps.now()) });
  }
  if (!commented) {
    await hold();
    const said = kind === "start_over" ? startOverComment(login) : postComment(kind, login, texts[0]!);
    await inLinear(() => own.postComment(issue.id, commentId, said));
  }
  // A request too long for one comment: the rest, in order, each with its own id and noted once
  // posted, all before the label moves, so the run that starts reads every one. Looked up by its
  // id first: a write may have got there when its note did not.
  for (let part = 1; part < texts.length; part++) {
    if ((record.posted ?? 1) > part) continue;
    const id = postId(kind, issue.id, `${postKey}#${part + 1}`);
    const there = await inLinear(() => own.comment(id, issue.id));
    if (there === null || there.issueId !== issue.id) {
      await hold();
      // Only a request for changes runs to more than one comment.
      await inLinear(() => own.postComment(issue.id, id, postComment(kind === "start_over" ? "changes" : kind, login, texts[part]!)));
    }
    await step({ posted: part + 1 });
  }
  if (!record.commented) await step({ commented: iso(deps.now()) });
  // A question the newest run left for later is withdrawn: no page asks it any more.
  if (kind === "start_over") {
    const sessions = deps.ui.runs.sessions ?? null;
    const newest = runsOf(seen, issue.title, deps.now())[0];
    if (sessions && newest) await closeParked(sessions, newest.runId, deps.now());
  }

  // The label: off and back on, as a person would move it. Noted only once it is off, with
  // Autopilot's newest note: a send again then knows a label that is on was put back, and a
  // run since is Autopilot's answer to it.
  if (label) {
    await hold();
    await inLinear(() =>
      own.removeLabel(issue.id, label.id).catch(async () => {
        await hold();
        return own.removeLabel(issue.id, label.id);
      }),
    );
  }
  await step({ cycling: { at: iso(deps.now()), lastNote } });
  await hold();
  const linear = await inLinear(() => deps.linear());
  // Off and not back on, the ticket would leave Autopilot: one more try before giving up.
  const added = await inLinear(() =>
    linear.addLabel(issue.id, deps.env.teamKey, TRIGGER_LABEL).catch(async () => {
      await hold();
      return linear.addLabel(issue.id, deps.env.teamKey, TRIGGER_LABEL);
    }),
  );
  if (!added) {
    deps.recent.note(where, `refused ${key}: no ${TRIGGER_LABEL} label in ${deps.env.teamKey}`);
    return json(409, { error: `the team has no ${TRIGGER_LABEL} label` });
  }
  await step({ cycled: iso(deps.now()) });
  return posted(false, asked.length > 0 ? " with findings from the code review" : "", left);
}

/**
 * POST /api/features/:key/drop. Takes a ticket that stopped off Autopilot: its label comes off,
 * as a person would take it off in Linear, and Home shows it no more. Nothing else on the ticket
 * changes. A ticket with a run going, or with a pull request waiting, keeps it. Sent again, it
 * finds the label gone and says it is done. It waits for a post to the ticket that is on its
 * way: that post may be putting the label back.
 */
export async function dropTicket(key: string, login: string, deps: Deps): Promise<HttpResponse> {
  const where = `POST /api/features/${key}/drop`;
  if (!isTeamKey(deps, key)) return json(404, { error: "no such ticket" });
  const writes = deps.ui.development.writes;
  if (!writes) return json(409, { error: POST_NO_BUCKET });
  let lease: PostLease | null;
  try {
    lease = await takePostLease(deps, writes, key);
  } catch (error) {
    deps.recent.note(where, `the lease on ${key}'s posts could not be taken: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (!lease) return json(409, { error: POST_BUSY });
  try {
    const issue = await featureIssue(deps, key);
    if (!issue) return json(404, { error: "no such ticket" });
    const label = labelOf(issue);
    if (!label) return json(200, { ok: true });
    const board = boardIssueOf(issue);
    const { row } = whereItStands(board, statesOf((await detailsOf(deps, board)).details), deps.now(), await liveNow(deps));
    if (!row) return json(404, { error: "no such ticket" });
    if (row.status === "agent_working" || row.status === "queued") {
      return json(409, { error: "Autopilot is working on this ticket" });
    }
    if (row.status !== "blocked" && row.status !== "failed") return json(409, { error: POST_NOT_STOPPED });
    const own = await inLinear(() => deps.ui.development.linear());
    await inBucket(() => holdPostLease(deps, writes, lease));
    await inLinear(() => own.removeLabel(issue.id, label.id));
    deps.webMemory.home = undefined;
    deps.recent.note(where, `${login} took ${key} off Autopilot`);
    // Insights: the ticket is over without a merge; its bar ends here.
    await keepDropped(deps, key);
    // A start that was under way may have launched its task after the look above: the start
    // job looks at the label once more just before it launches, and this looks for its task
    // once more after the label is off. Either way no run goes on a ticket that is off.
    await stopTicketRuns(key, login, deps, where).catch((error: unknown) =>
      deps.recent.note(where, `${key}'s tasks could not be looked at again after it was taken off Autopilot: ${safeReason(error)}`),
    );
    return json(200, { ok: true });
  } catch (error) {
    if (!(error instanceof PostLeaseLost)) throw error;
    deps.recent.note(where, `${login}'s taking ${key} off Autopilot stopped partway: its lease ran short`);
    return json(409, { error: POST_STOPPED });
  } finally {
    await releasePostLease(deps, writes, lease);
  }
}
