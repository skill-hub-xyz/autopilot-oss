/**
 * Made-up answers for Development and Feature detail. Every ticket, person and
 * address here is invented; an address is on example.com.
 *
 * `?sample=` picks a case: `empty` (day 0, nothing of Autopilot's yet), `error`, `slow` or
 * `paused`. `kept`: ENG-904's questions were answered, and that answer's run did not start.
 * `github-review`, `github-changes`, `github-changes-maybe`, `github-check`, `github-check-app` and `github-met`:
 * what the merge rules set on the code host need of ENG-911's web pull request (github-rules.ts).
 * `opened-as-app`, `github-behind` (Update branch) and `sign-in-to-merge`: merges and pull
 * requests in each person's own name (as-you.ts).
 */
import type {
  CommitRow,
  FeatureDetail,
  FeaturePart,
  FeatureRepoRow,
  FeatureRow,
  FeatureRun,
  UsageTotal,
  OpenPullRow,
  PartStage,
  PendingAsk,
  RepoKey,
  TeamTicketRow,
  TicketRow,
} from "../api/types";
import { MERGE_AS_WORDS, REPO_QUESTION, codexCostUsd, pullOverWords, usageTotal, type SessionUsage } from "@autopilot/core/screens";
import { REPO_CHECKING, REPO_CHECK_ASKS, sampleRepoAsk } from "./repo-check";
import { CONFLICTED, sampleConflicts, sampleFix, sampleFixWord, sampleMergeFix, sampleMergedAfterFix } from "./conflicts";
import { sampleExplain, sampleExplanations } from "./explained";
import { withSampleChecks } from "./pull-check";
import { sampleBehind, sampleCannotAct, sampleMergeAsYou, sampleUpdateBranch, withAsYou } from "./as-you";
import { sampleCheckFailed, sampleRules } from "./github-rules";
import { sampleChanges, sampleCounts, sampleFiles } from "./files";
import { ago, backlog, gates, pullUrl, sampleStartedAnyway, sampleStartedOver, tickets } from "./home";
import { sampleRunAuto } from "./settings";
import { SAMPLE_REPOSITORIES } from "./repositories";

/**
 * Settings, Runs' "Merge automatically" in the samples (`?sample=auto-merge`, `auto-all`): ENG-893
 * was merged by Autopilot by itself, in sample-approver's name; ENG-911 waits: Codex asked for
 * changes on its open pull request; and ENG-902 stays for a person: Codex approved it before the
 * switch was turned on. With `?sample=auto-record`, ENG-902's approval is in Codex's comment on
 * the code host only, not on Autopilot's own record, as for every pull request reviewed before
 * the record was kept.
 */
const AUTO_MERGED = "ENG-893";
const autoWaits = (key: string, scenario: string | null): string | undefined =>
  key === "ENG-911"
    ? "Codex asked for changes."
    : key === "ENG-902"
      ? // Conflicted but in `auto-merge` and `auto-record` (conflicts.ts), where it has none.
        scenario === "auto-merge"
        ? "Codex approved it before Merge automatically was turned on: it waits for a person."
        : scenario === "auto-record"
          ? "Codex's approval is not on Autopilot's own record: it waits for a person."
          : "It conflicts with its base branch."
      : undefined;
const autoMergeOn = (scenario: string | null) => sampleRunAuto(scenario).autoMerge;
const autoMergedOf = (key: string, scenario: string | null) =>
  key === AUTO_MERGED && autoMergeOn(scenario) ? { as: "sample-approver", at: ago(1 * HOUR) } : undefined;
import type { SampleAnswer, SampleRoute } from "./registry";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 3000;

/** The repositories' full names, owner and name, made up. */
const FULL = {
  backend: "example-org/backend",
  mobile: "example-org/mobile",
  web: "example-org/web",
} as const;

/** A sample repository's full name: every one is example-org's. */
const fullOf = (repo: RepoKey): string => `example-org/${repo}`;

/**
 * A made-up commit sha of 40 hex digits, the same for the same seed. The sums are made in 32
 * bits, and each digit is taken from the top: plain multiplication loses the low bits past 2^53,
 * which made every sha nought.
 */
function sha(seed: number): string {
  let out = "";
  let n = Math.imul(seed, 2654435761) >>> 0;
  while (out.length < 40) {
    n = (Math.imul(n, 1103515245) + 12345) >>> 0;
    out += (n >>> 28).toString(16);
  }
  return out;
}

/** A sample pull request's head commit, as the ticket's page has it: the Reviews card names it. */
export const sampleSha = (pullNumber: number): string => sha(pullNumber);

/** Where a part stands, from the ticket's state and its pull request. */
function stageOf(row: TicketRow, repo: RepoKey, state: "open" | "merged" | "closed" | null, index: number, current: number): PartStage {
  if (state === "open" && row.conflicts?.state === "fixing") return "fixing_conflicts";
  if (state === "open" && row.conflicts?.state === "merging") return "merging";
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  if (state === "open") return row.key === "ENG-901" ? "checks_running" : "ready_to_merge";
  switch (row.status) {
    case "queued":
      return row.held ? "held" : "queued";
    case "agent_working":
      return index === current ? "implementing" : index < current ? "no_pull" : "waiting";
    case "failed":
    case "blocked":
      return index === current ? "stopped" : "waiting";
    default:
      return repo === row.repo ? "no_pull" : "waiting";
  }
}

function partsOf(row: TicketRow): FeaturePart[] {
  const parts = row.parts ?? (row.repo === null ? [] : [{ repo: row.repo, pull: row.pull }]);
  const current = parts.findIndex((part) => part.repo === row.repo);
  return parts.map((part, index) => ({
    repo: part.repo,
    stage: stageOf(row, part.repo, part.pull?.state ?? null, index, current),
    pull: part.pull ? { repo: fullOf(part.repo), number: part.pull.number, url: part.pull.url, state: part.pull.state } : null,
  }));
}

function nextOf(row: TicketRow): FeatureRow["next"] {
  if (row.key === "ENG-904") return { kind: "answer", label: "Answer 3 questions" };
  if (row.key === REPO_CHECK_ASKS.key) return { kind: "answer", label: "Pick the repository" };
  if (row.held) return { kind: "open", label: "See what it waits for" };
  if (row.conflicts?.state === "fixing" || row.conflicts?.state === "merging") return { kind: "open", label: "Follow the fix" };
  switch (row.status) {
    case "needs_you":
      return { kind: "merge", label: "Merge feature" };
    case "agent_working":
      return { kind: "watch", label: "Watch live" };
    case "queued":
      return { kind: "wait", label: "Starting" };
    case "failed":
    case "blocked":
      return { kind: "open", label: "See why it stopped" };
    case "merged":
    case "done":
      return { kind: "done", label: "Done" };
    default:
      return { kind: "done", label: "Cancelled" };
  }
}

function features(scenario: string | null): FeatureRow[] {
  if (scenario === "empty") return [];
  return tickets().map((row) => ({
    key: row.key,
    title: row.title,
    url: row.url,
    status: row.status,
    parts: partsOf(row).map((part) => {
      const auto = part.pull?.state === "merged" ? autoMergedOf(row.key, scenario) : undefined;
      return auto ? { ...part, autoMerged: auto } : part;
    }),
    next: nextOf(row),
    updatedAt: row.updatedAt,
    ...(row.conflicts ? { conflicts: row.conflicts } : {}),
    ...(row.held ? { held: row.held } : {}),
  }));
}

function pulls(scenario: string | null): OpenPullRow[] {
  const agent = scenario === "empty" ? [] : features(scenario).flatMap((row) =>
    row.parts.flatMap((part): OpenPullRow[] =>
      part.pull?.state === "open"
        ? [
            {
              repo: part.repo,
              fullName: part.pull.repo,
              number: part.pull.number,
              title: `${row.key} ${row.title}`,
              url: part.pull.url,
              draft: false,
              author: { kind: "agent", login: "example-autopilot", you: false },
              ticketKey: row.key,
              checks: part.stage === "checks_running" ? "running" : sampleCheckFailed(row.key, part.repo, scenario) ? "failed" : "passed",
              checksStale: false,
              review: part.stage === "checks_running" ? "none" : "approved",
              reviewBy: part.stage === "checks_running" ? null : "codex",
              openedAt: row.updatedAt,
              headSha: sha(part.pull.number),
              // What the merge rules say of it (github-rules.ts), in Merge's place.
              ...rulesOnRow(row.key, part.repo, scenario),
              // Behind its base branch (as-you.ts).
              ...(sampleBehind(row.key, part.repo, part.pull, scenario)?.blocks ? { githubBlocks: sampleBehind(row.key, part.repo, part.pull, scenario)!.blocks! } : {}),
            },
          ]
        : [],
    ),
  );
  const people: OpenPullRow[] = [
    {
      repo: "mobile",
      fullName: FULL.mobile,
      number: 98,
      title: "Move the project to generated Xcode files",
      url: pullUrl("mobile", 98),
      draft: false,
      author: { kind: "person", login: "sample-approver", you: true },
      ticketKey: null,
      checks: "passed",
      checksStale: false,
      review: "none",
      reviewBy: null,
      openedAt: ago(2 * DAY),
      headSha: sha(98),
    },
    {
      repo: "web",
      fullName: FULL.web,
      number: 90,
      title: "Try a new font for headings",
      url: pullUrl("web", 90),
      draft: true,
      author: { kind: "person", login: "sample-teammate", you: false },
      ticketKey: null,
      checks: "none",
      checksStale: false,
      review: "none",
      reviewBy: null,
      openedAt: ago(5 * DAY),
      headSha: sha(90),
    },
  ];
  return [...agent, ...people];
}

/** What the Pull requests tab says of a sample row where the merge rules would not let it merge. */
function rulesOnRow(key: string, repo: RepoKey, scenario: string | null): Pick<OpenPullRow, "githubBlocks" | "method"> {
  const github = sampleRules(key, repo, scenario);
  return {
    ...(github.blocks !== null ? { githubBlocks: github.blocks } : {}),
    ...(github.method !== "merge" ? { method: github.method } : {}),
  };
}

/** An open pull request's row with what the merge rules need of it: a required check that failed shows in its checks too. */
function withRules(row: FeatureRepoRow, key: string, scenario: string | null): FeatureRepoRow {
  if (row.pull?.state !== "open") return row;
  const github = sampleBehind(key, row.repo, row.pull, scenario) ?? sampleRules(key, row.repo, scenario);
  if (!sampleCheckFailed(key, row.repo, scenario) || row.evidence === null) return { ...row, github };
  return {
    ...row,
    github,
    checks: "failed",
    checksNote: "1 of 2 passed, 1 failed",
    evidence: { ...row.evidence, checks: row.evidence.checks.map((check) => (check.name === "typecheck" ? { ...check, state: "failed" } : check)) },
  };
}

function teamTickets(scenario: string | null): TeamTicketRow[] {
  const labelled: TeamTicketRow[] =
    scenario === "empty"
      ? []
      : tickets()
          .filter((row) => row.status !== "merged" && row.status !== "done" && row.status !== "cancelled")
          .map((row) => ({
            key: row.key,
            title: row.title,
            url: row.url,
            state: row.status === "queued" ? "Todo" : "In Progress",
            repo: row.repo,
            labelled: true,
            updatedAt: row.updatedAt,
          }));
  const others: TeamTicketRow[] = backlog().map((row) => ({
    key: row.key,
    title: row.title,
    url: row.url,
    state: row.readiness === "not_suitable" ? "Backlog" : "Todo",
    repo: row.repo,
    labelled: false,
    updatedAt: row.updatedAt,
  }));
  return [...labelled, ...others].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function commits(): CommitRow[] {
  const commit = (seed: number, repo: RepoKey, title: string, author: string | null, age: number, ticketKey: string | null): CommitRow => ({
    repo,
    sha: sha(seed),
    title,
    author,
    url: `https://example.com/github/${repo}/commit/${sha(seed)}`,
    at: ago(age),
    ticketKey,
  });
  return [
    commit(1, "backend", "Merge pull request #35: ENG-911 limit sign-in attempts", "sample-approver", 3 * HOUR, "ENG-911"),
    commit(2, "web", "Merge pull request #88: ENG-919 fix the total", "sample-admin", 2 * HOUR, null),
    commit(3, "backend", "Merge pull request #29: ENG-896 validate phone numbers", "sample-approver", 25 * MINUTE, "ENG-896"),
    commit(4, "backend", "Faster search", "sample-approver", 26 * HOUR, null),
    commit(5, "mobile", "Calendar sync", "sample-admin", 3 * DAY, null),
    commit(6, "mobile", "Bump the version to 2.14", null, 4 * DAY, null),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * Tickets sent again after their pull request was merged: each started afresh on a new branch
 * (`-2`), with a pull request of its own, and the page shows the earlier one too.
 */
const SENT_AGAIN: Record<string, FeatureRepoRow["earlier"]> = {
  "ENG-893": [{ repo: FULL.backend, number: 21, url: pullUrl("backend", 21), state: "merged" }],
};

const DEPLOY: Readonly<Record<RepoKey, string | undefined>> = {
  backend: "Deploys to production on merge",
  mobile: "Released with the next app build",
  web: "Amplify deploys on merge",
};

/** Each sample repository's title prefix, as Settings, Repositories has it (repositories.ts). */
function prefixOf(repo: RepoKey): { prefix?: string } {
  const prefix = SAMPLE_REPOSITORIES.find((target) => target.key === repo)?.prefix;
  return prefix ? { prefix } : {};
}

function repoRow(feature: FeatureRow, part: FeaturePart, index: number): FeatureRepoRow {
  if (part.pull === null) {
    return {
      ...part,
      ...prefixOf(part.repo),
      pull: null,
      checks: null,
      checksStale: false,
      checksNote: null,
      review: null,
      reviewBy: null,
      deploy: DEPLOY[part.repo] ?? null,
      evidence: null,
    };
  }
  const open = part.pull.state === "open";
  const running = part.stage === "checks_running";
  return {
    ...part,
    ...prefixOf(part.repo),
    pull: {
      ...part.pull,
      title: `${feature.key} ${feature.title}`,
      draft: false,
      branch: `autopilot/${feature.key.toLowerCase()}${feature.parts.length > 1 ? `-part-${index + 1}` : ""}${SENT_AGAIN[feature.key] ? "-2" : ""}`,
      headSha: sha(part.pull.number),
      ...sampleCounts(sampleChanges(feature.key, feature.title, part.repo)),
      mergeable: open ? true : null,
    },
    checks: open ? (running ? "running" : "passed") : null,
    checksStale: false,
    checksNote: open ? (running ? "1 of 2 passed, 1 running" : "2 of 2 passed") : null,
    review: open ? (running ? "none" : "approved") : null,
    reviewBy: open && !running ? "codex" : null,
    deploy: DEPLOY[part.repo] ?? null,
    ...(SENT_AGAIN[feature.key] ? { earlier: SENT_AGAIN[feature.key] } : {}),
    evidence: {
      checksStale: false,
      summary: `The ${part.repo} side of “${feature.title}”: the change, its tests, and nothing else.`,
      ran: "npm test: 38 passed\nnpx tsc --noEmit: no errors",
      checks: [
        { name: "test", state: "passed", url: `https://example.com/github/${part.repo}/actions/runs/${100 + index}` },
        { name: "typecheck", state: running ? "running" : "passed", url: null },
      ],
      screens:
        part.repo === "backend"
          ? []
          : [
              { label: "Before", url: `https://example.com/screens/${feature.key}-before.png` },
              { label: "After", url: `https://example.com/screens/${feature.key}-after.png` },
            ],
      // The commit Codex read: ENG-911's web half has a newer commit since, so its verdict is marked.
      codex: running
        ? null
        : {
            verdict: "approve",
            text: "Matches the ticket and the plan. One note: no metrics yet, fine for now.",
            at: ago(2 * HOUR),
            sha: feature.key === "ENG-911" && part.repo === "web" ? sha(part.pull.number + 500) : sha(part.pull.number),
          },
      notDone: index === 0 ? ["A line in the changelog, as the ticket asks."] : [],
    },
  };
}

/**
 * ENG-904's questions, as its last run's session left them for later when nobody answered in two
 * hours: the page shows the run page's own question card for them. Sample mode takes no answer
 * for this run (only the sample session's run does), so Send answer is refused there.
 */
function sampleAsk(runId: string, kept = false): PendingAsk {
  return {
    v: 1,
    askId: "a9b8c7d6e5f40",
    kind: "questions",
    questions: [
      {
        header: "Keep",
        question: "How long should an export be kept?",
        options: [
          { label: "7 days (Recommended)", description: "Then the file is deleted from storage." },
          { label: "24 hours", description: "Less kept, but a link in an email may expire first." },
        ],
      },
      {
        header: "Failure",
        question: "Should a failed export email the person who asked?",
        options: [{ label: "Yes, after the last retry (Recommended)" }, { label: "No, show it on the exports page only" }],
      },
      {
        header: "Who",
        question: "May members export, or admins only?",
        options: [{ label: "Admins only (Recommended)" }, { label: "Members too, their own projects only" }],
      },
    ],
    runId,
    askedAt: ago(3 * HOUR),
    waitUntil: ago(HOUR),
    parkedAt: ago(HOUR),
    ticket: "ENG-904",
    ...(kept
      ? {
          kept: {
            v: 1 as const,
            askId: "a9b8c7d6e5f40",
            answer: {
              kind: "questions" as const,
              answers: [{ picked: ["7 days (Recommended)"] }, { picked: ["Yes, after the last retry (Recommended)"] }, { picked: ["Admins only (Recommended)"] }],
            },
            by: "sample-admin",
            at: ago(20 * MINUTE),
          },
        }
      : {}),
  };
}

function detail(key: string, scenario: string | null): FeatureDetail | null {
  const listed = features(scenario).find((row) => row.key === key);
  if (!listed) return null;
  // A merge that followed a fix of the pull request's conflicts (conflicts.ts): the ticket shows merged from then on.
  const feature: FeatureRow = sampleMergedAfterFix(key, Date.now())
    ? {
        ...listed,
        status: "merged",
        parts: listed.parts.map((part) => (part.pull ? { ...part, stage: "merged", pull: { ...part.pull, state: "merged" } } : part)),
      }
    : listed;
  // The stopped-on-pull samples: the pull request's checks passed before the run that failed began.
  const stoppedOnPull = key === STOPPED_ON_PULL && scenario?.startsWith("stopped-on-pull") === true;
  // Request changes over two pull requests (reviews.ts): ENG-911's backend half is still open.
  const twoPulls = key === "ENG-911" && scenario === "two-pulls";
  const shownParts = stoppedOnPull
    ? feature.parts.map((part) => (part.pull?.state === "open" ? { ...part, stage: "ready_to_merge" as const } : part))
    : twoPulls
      ? feature.parts.map((part) => (part.pull ? { ...part, stage: "ready_to_merge" as const, pull: { ...part.pull, state: "open" as const } } : part))
      : feature.parts;
  const repos = shownParts.map((part, index) => withAsYou(withRules(repoRow(feature, part, index), key, scenario), key, scenario));
  // The repository check that asks which repository (repo-check.ts): its question is the page's ask card.
  const repoAsking = key === REPO_CHECK_ASKS.key;
  const checking = key === REPO_CHECKING.key;
  const asking = key === "ENG-904" || repoAsking;
  const gate = gates().find((each) => each.ticketKey === key);
  // As the server does it: every open pull request, in the plan's order, or none until each may be merged.
  const open = repos.filter((row) => row.pull?.state === "open");
  const waiting = open.find((row) => row.checks !== "passed" && row.checks !== "none");
  // The merge rules set on the code host come before Autopilot's own (github-rules.ts).
  const ruled = open.find((row) => row.github?.blocks);
  // Linear marks a ticket Done when its first pull request merges: a merged one may have parts open.
  // As the server's merge gate: not once a part was closed without merging.
  const doneEarly = feature.status === "merged" && open.length > 0 && !repos.some((row) => row.pull?.state === "closed");
  // ENG-902's other states (conflicts.ts): no merge on offer while checks run, or a check that failed.
  const conflicted = key === CONFLICTED;
  const waitedOn =
    open.length === 0
      ? null
      : feature.status !== "needs_you" && !doneEarly
        ? "Autopilot is working on it."
        : conflicted && scenario === "no-merge"
          ? `backend #${open[0]!.pull!.number}: Checks are still running: build.`
          : ruled
            ? `${ruled.repo} #${ruled.pull!.number}: ${ruled.github!.blocks}`
            : waiting
              ? `${waiting.repo} #${waiting.pull!.number}: ${waiting.checks === "failed" ? "A check failed: test." : "Checks are still running: build."}`
              : null;
  // Merge goes out in the reader's name: where Autopilot cannot act as them, it is not offered (as-you.ts).
  const cannotAct = waitedOn === null && open.length > 0 ? sampleCannotAct(scenario) : null;
  const mergeWait = cannotAct !== null ? MERGE_AS_WORDS[cannotAct] : waitedOn;
  const failedChecks = conflicted && scenario === "checks-failed" ? { failedChecks: ["test"], failedCheckIds: ["run:7001"] } : {};
  const merge =
    mergeWait === null
      ? open.map((row) => ({
          repo: row.pull!.repo,
          number: row.pull!.number,
          sha: row.pull!.headSha,
          ...(row.checks === "none" ? { noChecks: true } : {}),
          ...failedChecks,
          ...(row.github && row.github.method !== "merge" ? { method: row.github.method } : {}),
        }))
      : [];
  // A fix of its conflicts under way makes it an agent's work, its merge still on offer, as the server has it.
  const fixWord = sampleFixWord(key, Date.now(), scenario);
  // A held ticket has had no run (held.ts on the server). One started over keeps its earlier runs.
  const overAt = sampleStartedOver.get(key);
  const runs = feature.held || (feature.status === "queued" && overAt === undefined) ? [] : runsOf(feature, scenario);
  const questions = repoAsking
    ? [REPO_QUESTION]
    : asking
      ? ["How long should an export be kept?", "Should a failed export email the person who asked?", "May members export, or admins only?"]
      : [];
  // Merge automatically: what holds ENG-911 and ENG-902 back, by Merge, while the switch is on.
  const waitsFor = autoWaits(key, scenario);
  const autoMerge = autoMergeOn(scenario) && merge.length > 0 ? (waitsFor !== undefined ? { waits: waitsFor, on: null, as: null } : { waits: null, on: null, as: "sample-approver" }) : null;
  const autoMerged = autoMergedOf(key, scenario);
  return {
    key,
    title: feature.title,
    url: feature.url,
    status: fixWord !== null ? "agent_working" : stoppedOnPull ? "failed" : feature.status,
    state: feature.status === "merged" ? "Done" : feature.status === "queued" && overAt === undefined ? "Todo" : "In Progress",
    ...(fixWord !== null ? { conflicts: fixWord } : feature.conflicts ? { conflicts: feature.conflicts } : {}),
    ...(feature.held ? { held: feature.held } : {}),
    doneEarly,
    longThread: false,
    repos: autoMerged ? repos.map((row) => (row.pull?.state === "merged" ? { ...row, autoMerged } : row)) : repos,
    thread: [
      // The repository check's choice, a line for each repository; none while it checks or asks.
      ...(repoAsking || checking
        ? []
        : [
            {
              id: `${key}-plan`,
              kind: "plan" as const,
              who: { kind: "agent" as const, name: "Claude", avatarUrl: null },
              text: "Add the change behind the existing service, with a test for each case.",
              items: feature.parts.map((part) => `${part.repo[0]!.toUpperCase()}${part.repo.slice(1)}: the ${part.repo} side of the ticket`),
              at: ago(5 * HOUR),
            },
          ]),
      ...(asking
        ? [
            {
              id: `${key}-questions`,
              kind: "question" as const,
              who: { kind: "agent" as const, name: "Claude", avatarUrl: null },
              text: "Claude needs answers to go on.",
              items: questions,
              at: ago(repoAsking ? 8 * MINUTE : 50 * MINUTE),
            },
          ]
        : checking
          ? []
          : [
            {
              id: `${key}-comment`,
              kind: "comment" as const,
              who: { kind: "person" as const, name: "Sample Admin", avatarUrl: null },
              text: "Looks right. Keep the old endpoint for a release.",
              items: [],
              at: ago(3 * HOUR),
            },
          ]),
      // Its start over, as the server reads it back from its note.
      ...(overAt === undefined
        ? []
        : [
            {
              id: `${key}-start-over`,
              kind: "start_over" as const,
              who: { kind: "person" as const, name: "sample-approver", avatarUrl: null },
              text: "",
              items: [],
              at: new Date(overAt).toISOString(),
            },
          ]),
      // Merged by Autopilot by itself, as the server tells it.
      ...repos.flatMap((row) =>
        autoMerged && row.pull?.state === "merged"
          ? [
              {
                id: `${key}-auto-merge-${row.pull.number}`,
                kind: "merged" as const,
                who: { kind: "agent" as const, name: "Autopilot", avatarUrl: null },
                text: `Autopilot merged it in ${autoMerged.as}'s name, once Codex had approved the code and its checks had passed. Nobody pressed Merge.`,
                items: [],
                at: autoMerged.at,
                merged: { repo: row.pull.repo, number: row.pull.number, as: autoMerged.as },
              },
            ]
          : [],
      ),
    ],
    runs,
    questions,
    stopped: stoppedOnPull ? "The run could not finish." : gate?.kind === "blocked" ? gate.detail : null,
    account: stoppedOnPull ? FOLLOW_UP_ACCOUNT : gate?.kind === "blocked" ? SAMPLE_ACCOUNT : null,
    ...(autoMerge ? { autoMerge } : {}),
    afterStop: stoppedOnPull
      ? {
          repo: FULL.web,
          number: 12,
          asked: 'make these changes: "Show the plan\'s renewal date under its name"',
          pushed: scenario === "stopped-on-pull-pushed",
        }
      : null,
    pending: repoAsking ? sampleRepoAsk() : asking && runs[0] ? sampleAsk(runs[0].runId, scenario === "kept") : null,
    can: {
      merge,
      mergeWait,
      answer: asking,
      requestChanges: feature.status === "needs_you" && open.length > 0 && !stoppedOnPull,
      retry: gate?.kind === "blocked" || stoppedOnPull,
      drop: gate?.kind === "blocked" || asking || stoppedOnPull,
      // ENG-899 stopped with no pull request: it may start over. ENG-901's pull request is open: not yet.
      startOver: gate?.kind === "blocked" && open.length === 0 && !stoppedOnPull,
      startOverWait: stoppedOnPull ? "web #12 is open: merge or close it first." : null,
      ...(cannotAct !== null ? { asYou: cannotAct } : {}),
    },
    ages: { linear: ago(20_000), github: open.length > 0 ? ago(45_000) : null, readiness: ago(3 * MINUTE) },
    generatedAt: ago(3 * MINUTE),
  };
}

/**
 * What each run used, as its end note records it (core's usage.ts): Claude Code's sessions at API
 * prices, Codex's reviews at list prices. ENG-896's run that stopped by itself is from before
 * runs recorded it: it shows nothing.
 */
const codex = (step: SessionUsage["step"], input: number, cached: number, output: number, seconds: number): SessionUsage => {
  const tokens = { input, output, cacheRead: cached, cacheWrite: 0 };
  return { company: "openai", step, model: "gpt-6.2-sol", effort: "high", costUsd: codexCostUsd("gpt-6.2-sol", tokens), tokens, turns: 1, ms: seconds * 1_000 };
};
const PLAN_USED: UsageTotal = usageTotal([
  {
    company: "anthropic",
    step: "plan",
    model: "claude-opus-5-5",
    effort: "max",
    costUsd: 0.8731,
    tokens: { input: 640, output: 9_870, cacheRead: 512_300, cacheWrite: 44_900 },
    turns: 9,
    ms: 5 * MINUTE + 48_000,
  },
  codex("plan_review", 6_204, 11_520, 2_410, 38),
])!;
const partUsed = (index: number): UsageTotal =>
  usageTotal([
    {
      company: "anthropic",
      step: "work",
      model: "claude-opus-5-5",
      effort: "max",
      costUsd: 2.2145 + index * 0.8,
      tokens: { input: 1_220 + index * 300, output: 31_800 + index * 5_000, cacheRead: 1_604_000 + index * 400_000, cacheWrite: 61_200 + index * 9_000 },
      turns: 30 + index * 4,
      ms: (14 + index * 4) * MINUTE + 21_000,
    },
    {
      company: "anthropic",
      step: "explain",
      model: "claude-haiku-5-5",
      effort: "high",
      costUsd: 0.04 + index * 0.01,
      tokens: { input: 200, output: 5_000, cacheRead: 300_000, cacheWrite: 10_000 },
      turns: 4,
      ms: 2 * MINUTE,
    },
    codex("code_review", 14_830 + index * 2_000, 30_208, 4_960 + index * 600, 52 + index * 6),
  ])!;

function runsOf(feature: FeatureRow, scenario: string | null = null): FeatureRun[] {
  // ENG-896's last run was adding to its pull request when a person merged it outside Autopilot: it stopped by itself.
  const over: FeatureRun[] =
    feature.key === "ENG-896"
      ? [
          {
            runId: "c0ffee000896",
            kind: "code",
            repo: "backend",
            startedAt: ago(40 * MINUTE),
            endedAt: ago(26 * MINUTE),
            outcome: "stopped",
            why: pullOverWords({ state: "merged", by: "sample-approver" }),
          },
        ]
      : [];
  // ENG-901 in the stopped-on-pull samples: the run asked for changes on its open pull request failed.
  const followUp: FeatureRun[] =
    feature.key === STOPPED_ON_PULL && scenario?.startsWith("stopped-on-pull")
      ? [{ runId: "c0ffee000901", kind: "code", repo: "web", startedAt: ago(70 * MINUTE), endedAt: ago(48 * MINUTE), outcome: "failed" }]
      : [];
  // The repository check's own run, and nothing before it: it is the ticket's first.
  if (feature.key === REPO_CHECK_ASKS.key) {
    return [{ runId: REPO_CHECK_ASKS.runId, kind: "plan", repo: null, startedAt: ago(10 * MINUTE), endedAt: ago(8 * MINUTE), outcome: "stopped", usage: null }];
  }
  if (feature.key === REPO_CHECKING.key) {
    return [{ runId: REPO_CHECKING.runId, kind: "plan", repo: null, startedAt: ago(1 * MINUTE), endedAt: null, outcome: "running", usage: null }];
  }
  return [...over, ...followUp, ...[
    { runId: "aaaaaaaaaaa1", kind: "plan", repo: null, startedAt: ago(5 * HOUR + 6 * MINUTE), endedAt: ago(5 * HOUR), outcome: "planned", usage: PLAN_USED } satisfies FeatureRun,
    ...feature.parts.map((part, index): FeatureRun => ({
      runId: `bbbbbbbbbbb${index + 1}`,
      kind: "code" as const,
      repo: part.repo,
      startedAt: ago(4 * HOUR - index * HOUR),
      endedAt: part.stage === "implementing" ? null : ago(4 * HOUR - index * HOUR - 18 * MINUTE),
      outcome: part.stage === "implementing" ? ("running" as const) : part.pull ? ("pull_request" as const) : ("stopped" as const),
      // A part under way has recorded nothing on the ticket yet.
      usage: part.stage === "implementing" ? null : partUsed(index),
    })),
    ].reverse()];
}

/**
 * The ticket the `stopped-on-pull` samples are about: the run asked for changes on its open pull
 * request failed, and the pull request may still be merged as it stands. `stopped-on-pull-pushed`:
 * that run pushed to the branch before it failed.
 */
const STOPPED_ON_PULL = "ENG-901";

/** What the sample run on ENG-901's open pull request said when it failed. */
const FOLLOW_UP_ACCOUNT =
  "Claude Code could not finish.\n\nThe billing page's tests need the payments sandbox, which did not answer. The pull request is as it was before this run.";

/** What a sample run said when it stopped. */
const SAMPLE_ACCOUNT =
  "Claude Code could not do this ticket.\n\nI made no changes. The ticket asks for a test on a real device, which a run cannot do. Someone with the device needs to run it and post the result.";

async function read(scenario: string | null, body: () => unknown): Promise<SampleAnswer> {
  if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
  if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
  return { status: 200, body: body() };
}

const textOf = (body: unknown) =>
  typeof body === "object" && body !== null && typeof (body as { text?: unknown }).text === "string"
    ? (body as { text: string }).text.trim()
    : "";

export const DEVELOPMENT_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/development/features",
    answer: ({ scenario }) => read(scenario, () => ({ features: features(scenario), generatedAt: new Date().toISOString() })),
  },
  {
    method: "GET",
    path: "/api/development/pulls",
    answer: ({ scenario }) =>
      read(scenario, () => ({
        pulls: pulls(scenario),
        unread: [],
        stale: [],
        more: false,
        // Asking Codex is the review run's: its endpoint is not in this sample yet.
        canReview: false,
        generatedAt: ago(15_000),
      })),
  },
  {
    method: "GET",
    path: "/api/development/tickets",
    answer: ({ scenario }) =>
      read(scenario, () => ({ tickets: teamTickets(scenario), more: false, generatedAt: ago(10_000) })),
  },
  {
    method: "GET",
    path: "/api/development/commits",
    answer: ({ scenario }) =>
      read(scenario, () => ({
        commits: commits(),
        unread: scenario === "empty" ? [] : ["mobile"],
        stale: scenario === "empty" ? [] : [{ repo: "web", at: ago(4 * MINUTE) }],
        generatedAt: ago(4 * MINUTE),
      })),
  },
  {
    method: "GET",
    path: "/api/features/:key",
    async answer({ params, scenario }) {
      if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
      const found = detail(params.key ?? "", scenario);
      // As the server: the page's own read serves the explanations, and starts the ones missing.
      return found
        ? { status: 200, body: { ...found, explanations: withSampleChecks(sampleExplanations(found, Date.now(), { start: true, paused: scenario === "paused" }), Date.now()) } }
        : { status: 404, body: { error: "no such ticket" } };
    },
  },
  {
    method: "GET",
    path: "/api/features/:key/files",
    async answer({ params, scenario }) {
      if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
      const found = detail(params.key ?? "", scenario);
      return found ? { status: 200, body: sampleFiles(found, new Date().toISOString()) } : { status: 404, body: { error: "no such ticket" } };
    },
  },
  {
    method: "GET",
    path: "/api/features/:key/explanations",
    async answer({ params, scenario }) {
      if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      const found = detail(params.key ?? "", scenario);
      return found ? { status: 200, body: withSampleChecks(sampleExplanations(found, Date.now()), Date.now()) } : { status: 404, body: { error: "no such ticket" } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/explanations",
    answer({ params, body, scenario }) {
      const found = detail(params.key ?? "", scenario);
      if (!found) return { status: 404, body: { error: "no such ticket" } };
      const asked = typeof body === "object" && body !== null ? (body as { repo?: unknown; number?: unknown; byItself?: unknown; again?: unknown }) : {};
      if (typeof asked.repo !== "string" || typeof asked.number !== "number") return { status: 400, body: { error: "name a pull request" } };
      if (scenario === "error") return { status: 409, body: { error: "busy", running: 3, limit: 3 } };
      const answer = sampleExplain(found, asked.repo, asked.number, Date.now(), { byItself: asked.byItself === true, again: asked.again === true });
      return answer ? { status: 200, body: answer } : { status: 404, body: { error: "the ticket has no such pull request" } };
    },
  },
  {
    method: "GET",
    path: "/api/features/:key/conflicts",
    answer({ params, scenario }) {
      const found = detail(params.key ?? "", scenario);
      return found ? { status: 200, body: sampleConflicts(found, Date.now(), scenario) } : { status: 404, body: { error: "no such ticket" } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/conflicts",
    answer({ params, body, scenario }) {
      const found = detail(params.key ?? "", scenario);
      if (!found) return { status: 404, body: { error: "no such ticket" } };
      if (scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
      const answer = sampleFix(found, body, Date.now(), scenario);
      return answer ? { status: 200, body: answer } : { status: 404, body: { error: "the ticket has no such pull request" } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/merge",
    answer({ params, body, scenario }) {
      const found = detail(params.key ?? "", scenario);
      if (!found) return { status: 404, body: { error: "no such ticket" } };
      if (found.can.merge.length === 0) {
        return { status: 409, body: { error: "name every open pull request of the feature, in the plan's order" } };
      }
      // A pull request that conflicts is fixed first: nothing is merged now.
      const fixing = scenario === "error" ? [] : sampleMergeFix(found, body, Date.now(), scenario);
      if (fixing.length > 0) return { status: 200, body: { merged: [], failed: null, untried: [], refused: null, fixing } };
      if (scenario === "error") {
        const [first, second, ...rest] = found.can.merge;
        return {
          status: 200,
          body: {
            merged: first ? [{ repo: first.repo, number: first.number }] : [],
            failed: second ? { repo: second.repo, number: second.number, reason: "It changed since this page read it. Look again before merging." } : null,
            untried: rest.map((pull) => ({ repo: pull.repo, number: pull.number })),
            refused: null,
          },
        };
      }
      const asked = typeof body === "object" && body !== null ? (body as { pulls?: unknown }).pulls : null;
      const merged = Array.isArray(asked) ? asked.map((pull) => ({ repo: String(pull.repo), number: Number(pull.number) })) : [];
      return { status: 200, body: { merged, failed: null, untried: [], refused: null } };
    },
  },
  ...(["answer", "request-changes", "retry"] as const).map(
    (kind): SampleRoute => ({
      method: "POST",
      path: `/api/features/:key/${kind}`,
      answer({ params, body, scenario }) {
        const text = textOf(body);
        // Changes that send the code review's findings back may say nothing else.
        const findings = typeof body === "object" && body !== null ? (body as { findings?: unknown }).findings : undefined;
        const ticked = kind === "request-changes" && Array.isArray(findings) && findings.length > 0;
        // Trying again may say nothing.
        if ((text === "" && kind !== "retry" && !ticked) || text.length > 4000) {
          return { status: 400, body: { error: "say it in 1 to 4000 characters" } };
        }
        const key = typeof body === "object" && body !== null ? (body as { key?: unknown }).key : undefined;
        if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) return { status: 400, body: { error: "send the post's key" } };
        if (scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
        if (!detail(params.key ?? "", scenario)) return { status: 404, body: { error: "no such ticket" } };
        if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
        // Request changes sent before, with ticked findings that did not fit: Autopilot is starting on it.
        if (kind === "request-changes" && ticked && scenario === "sent-before") return { status: 200, body: { ok: true, restarted: false, starting: true, left: 2 } };
        return { status: 200, body: { ok: true, restarted: true } };
      },
    }),
  ),
  {
    method: "POST",
    path: "/api/features/:key/update-branch",
    answer({ params, body, scenario }) {
      const found = detail(params.key ?? "", scenario);
      if (!found) return { status: 404, body: { error: "no such ticket" } };
      return sampleUpdateBranch(found.key, body, found.repos, scenario);
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/start-anyway",
    answer({ params, scenario }) {
      const key = params.key ?? "";
      if (scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
      if (sampleStartedAnyway.has(key)) return { status: 200, body: { ok: true, already: true } };
      if (!detail(key, scenario)?.held) return { status: 404, body: { error: "the ticket is not held" } };
      sampleStartedAnyway.add(key);
      return { status: 200, body: { ok: true } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/start-over",
    answer({ params, body, scenario }) {
      const key = params.key ?? "";
      const postKey = typeof body === "object" && body !== null ? (body as { key?: unknown }).key : undefined;
      if (typeof postKey !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(postKey)) return { status: 400, body: { error: "send the post's key" } };
      if (scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
      // Pressed again: its note was written the first time, and nothing is written twice.
      if (sampleStartedOver.has(key)) return { status: 200, body: { ok: true, restarted: true } };
      const found = detail(key, scenario);
      if (!found) return { status: 404, body: { error: "no such ticket" } };
      if (found.can.startOverWait) return { status: 409, body: { error: "a pull request of this ticket is open: merge or close it first" } };
      if (found.can.startOver !== true) return { status: 409, body: { error: "the ticket has not stopped" } };
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
      sampleStartedOver.set(key, Date.now());
      return { status: 200, body: { ok: true, restarted: true } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/drop",
    answer({ params, scenario }) {
      if (!detail(params.key ?? "", scenario)) return { status: 404, body: { error: "no such ticket" } };
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
      return { status: 200, body: { ok: true } };
    },
  },
  {
    method: "POST",
    path: "/api/pulls/merge",
    answer({ body, scenario }) {
      // Merge goes out in the reader's name: where Autopilot cannot act as them, nothing merges.
      const cannot = sampleMergeAsYou(scenario);
      if (cannot !== null) return { status: 200, body: cannot };
      if (scenario === "error") {
        return { status: 200, body: { merged: false, reason: "It cannot be merged: the base branch moved." } };
      }
      const number = typeof body === "object" && body !== null ? Number((body as { number?: unknown }).number) : 0;
      return { status: 200, body: { merged: true, sha: sha(number + 1000) } };
    },
  },
];

