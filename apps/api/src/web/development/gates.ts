import type { GitHubNeed, GitHubNeeds, RepoTarget } from "@autopilot/core";
import type { BranchRules, CheckEntry, ChecksWord, GateReview, MergeMethod, PullDetail, PullGates, RequiredCheck } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { sinceChange } from "../../stamp";
import { readerOf } from "./facts";

/**
 * GitHub's merge rules, read and respected. An admin sets them in GitHub (rulesets, or branch
 * protection); Autopilot has none of its own. For one open pull request it reads what GitHub
 * requires and where the pull request stands, says what is met and what is missing and who it
 * waits on, and lets a merge go only where GitHub would. Rulesets are read in full ("Get rules
 * for a branch"); branch protection is seen through the pull request's own state, as GitHub gives
 * it: its verdict on the merge, its word on the reviews, which checks are required.
 *
 * Nothing GitHub leaves unsaid holds a person's merge back: a part it refused is "not known", and
 * a read that fails is no rule. GitHub's own refusal at the merge is shown when it comes. A merge
 * Autopilot makes by itself goes only on what is sure (githubRead).
 */

/** How long a branch's rules are reused. */
export const RULES_TTL_MS = 5 * 60_000;
/** How long GitHub's "this plan cannot have rules" is reused. */
export const NO_RULES_TTL_MS = 60 * 60_000;
/** How long one pull request's gates are reused by a page. A merge always reads them afresh. */
export const GATES_TTL_MS = 15_000;
/** After a read that failed, how long it is not asked again. */
const RETRY_MS = 15_000;

/** A branch's rules: "none" where the repository cannot have any; null when not known. */
type Rules = BranchRules | "none" | null;

interface Memory {
  /** `failed`: the read failed, and `value` is the last good answer handed back, or null. */
  rules: Map<string, { value: Rules; until: number; failed: boolean }>;
  gates: Map<string, { value: PullGates | null; readAt: number }>;
  /** What was noted once already, so a refusal is not noted on every read. */
  noted: Set<string>;
}

const memories = new WeakMap<Deps, Memory>();

function memoryOf(deps: Deps): Memory {
  let memory = memories.get(deps);
  if (!memory) {
    memory = { rules: new Map(), gates: new Map(), noted: new Set() };
    memories.set(deps, memory);
  }
  return memory;
}

function noteOnce(deps: Deps, where: string, key: string, words: string): void {
  const memory = memoryOf(deps);
  if (memory.noted.has(key)) return;
  memory.noted.add(key);
  deps.recent.note(where, words);
}

/**
 * The rules of the branch a pull request merges into, kept a while; with `fresh`, asked of GitHub
 * now whatever is kept. `read`: they are GitHub's answer, not the last good one handed back after
 * a read that failed.
 */
async function rulesFor(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  branch: string,
  where: string,
  fresh = false,
): Promise<{ rules: Rules; read: boolean }> {
  const reader = readerOf(deps, target.owner, target.name);
  if (!reader.rules) return { rules: null, read: false };
  const key = `${target.owner}/${target.name}:${branch}`.toLowerCase();
  const memory = memoryOf(deps);
  const now = deps.now();
  const held = memory.rules.get(key);
  if (!fresh && held && now < held.until) return { rules: held.value, read: !held.failed };
  try {
    const read = await reader.rules(branch);
    const value: Rules = read === null ? "none" : read;
    memory.rules.set(key, { value, until: now + (read === null ? NO_RULES_TTL_MS : RULES_TTL_MS), failed: false });
    return { rules: value, read: true };
  } catch (error) {
    noteOnce(deps, where, `rules ${key}`, `GitHub did not give the merge rules of ${target.name}'s ${branch}: ${safeReason(error)}`);
    // The last good answer stands a little longer; without one, not known.
    const value = held?.value ?? null;
    memory.rules.set(key, { value, until: now + RETRY_MS, failed: true });
    return { rules: value, read: false };
  }
}

/** One pull request's gates: afresh for a merge, else kept a few seconds. Null when not known. */
async function gatesFor(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  number: number,
  fresh: boolean,
  where: string,
): Promise<PullGates | null> {
  const reader = readerOf(deps, target.owner, target.name);
  if (!reader.gates) return null;
  const key = `${target.owner}/${target.name}#${number}`.toLowerCase();
  const memory = memoryOf(deps);
  const now = deps.now();
  const held = memory.gates.get(key);
  if (!fresh && held && sinceChange(deps, held.readAt) && now - held.readAt < GATES_TTL_MS) return held.value;
  try {
    const read = await reader.gates(number);
    if (read && read.refused.length > 0) {
      const parts = read.refused.map((refused) => refused.split(":")[0]).sort().join(",");
      noteOnce(deps, where, `refused ${target.owner}/${target.name} ${parts}`, `GitHub refused part of what its merge rules need of ${target.name}#${number}, which shows as not known: ${read.refused.join("; ")}`);
    }
    memory.gates.set(key, { value: read, readAt: now });
    return read;
  } catch (error) {
    noteOnce(deps, where, `gates ${target.owner}/${target.name}`, `GitHub did not say what its merge rules need of ${target.name}#${number}: ${safeReason(error)}`);
    memory.gates.set(key, { value: null, readAt: now - GATES_TTL_MS + RETRY_MS });
    return null;
  }
}

/**
 * What GitHub's merge rules need of one open pull request, as GitHub has it: read afresh with
 * `fresh` (a merge), else kept a few seconds (a page). Undefined where the reader cannot tell at
 * all: then nothing is said and nothing changes.
 */
export async function githubNeeds(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  pull: Pick<PullDetail, "number" | "headSha" | "base" | "checkList">,
  fresh: boolean,
  where: string,
): Promise<GitHubNeeds | undefined> {
  return (await githubRead(deps, target, pull, fresh, where))?.needs;
}

/**
 * What GitHub's merge rules need of one open pull request (githubNeeds), and whether that is sure:
 * the rules were GitHub's answer this time, not the last good one handed back after a read that
 * failed; and either the repository can have no rules, or the pull request's gates were read too,
 * with no part refused, and GitHub's own verdict lets a merge go. Only what is sure lets Autopilot
 * merge by itself (auto-merge.ts): branch protection of the older kind shows only in that verdict.
 * `rulesFresh`: the rules asked of GitHub now, never the kept copy.
 */
export async function githubRead(
  deps: Deps,
  target: Pick<RepoTarget, "owner" | "name">,
  pull: Pick<PullDetail, "number" | "headSha" | "base" | "checkList">,
  fresh: boolean,
  where: string,
  rulesFresh = false,
): Promise<{ needs: GitHubNeeds; sure: boolean } | undefined> {
  const reader = readerOf(deps, target.owner, target.name);
  if (!reader.gates) return undefined;
  const { rules, read } = pull.base ? await rulesFor(deps, target, pull.base, where, rulesFresh) : { rules: null, read: false };
  // A repository that cannot have rules has no branch protection either: nothing more to read.
  if (rules === "none") return { needs: NO_RULES, sure: read };
  const gates = await gatesFor(deps, target, pull.number, fresh, where);
  const verdict = gates?.mergeState ?? null;
  const lets = verdict === "clean" || verdict === "unstable" || verdict === "has_hooks";
  return { needs: needsOf(pull, gates, rules), sure: read && gates !== null && gates.refused.length === 0 && lets };
}

/** A repository or branch without merge rules on GitHub: today's merge, as it was. */
export const NO_RULES: GitHubNeeds = { rules: "none", needs: [], blocks: null, method: "merge" };

/** "a", "a and b", "a, b and 2 more". */
function names(all: readonly string[], most = 3): string {
  const each = [...new Set(all)];
  if (each.length <= 1) return each[0] ?? "";
  if (each.length <= most) return `${each.slice(0, -1).join(", ")} and ${each.at(-1)}`;
  return `${each.slice(0, most).join(", ")} and ${each.length - most} more`;
}

const reviewers = (reviews: readonly GateReview[]) => reviews.map((review) => review.author?.login ?? "someone");

const askedName = (asked: { kind: "person" | "team"; name: string }) => (asked.kind === "team" ? `the ${asked.name} team` : asked.name);

/** The worst of a check's runs: one that failed, else one going, else passed. */
function worst(states: readonly ChecksWord[]): ChecksWord {
  if (states.includes("failed")) return "failed";
  if (states.includes("running")) return "running";
  return states.length > 0 ? "passed" : "none";
}

const METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

/** Rules that, missing, are a reason of their own for GitHub to block a merge, whatever its reviews. */
const EXPLAINS_A_BLOCK: readonly GitHubNeed["kind"][] = ["queue", "checks", "behind", "conversations", "method"];

/**
 * What GitHub's rules need of a pull request, worked out from its rulesets (`rules`) and the pull
 * request's own state (`gates`), each part on its own: one GitHub did not give is "not known".
 * GitHub's own word wins over what is worked out from the parts: its review decision says whether
 * the reviews are met (where no ruleset asks for reviews, only as far as its verdict shows it holds
 * the merge), its verdict says whether the branch is behind, and a merge it blocks for a reason no
 * part shows is blocked all the same. A part that is missing blocks the merge even where
 * GitHub's verdict would let Autopilot through: Autopilot merges past no rule.
 */
export function needsOf(
  pull: Pick<PullDetail, "headSha" | "base" | "checkList"> & { checkList: readonly CheckEntry[] },
  gates: PullGates | null,
  rules: Rules,
): GitHubNeeds {
  if (rules === "none") return NO_RULES;
  const ruled = rules;
  const base = pull.base ?? "the base branch";
  const needs: GitHubNeed[] = [];
  const add = (kind: GitHubNeed["kind"], state: GitHubNeed["state"], text: string) => needs.push({ kind, state, text });

  // A merge queue: GitHub merges it, in its turn; Autopilot does not.
  if (gates?.queue === true || ruled?.queue === true) add("queue", "missing", "It merges through GitHub's merge queue: merge it on GitHub");

  // Reviews. Where a ruleset asks for them, GitHub's decision wins; without it, what the rulesets
  // ask, counted from the reviews. Elsewhere GitHub gives a decision too, on branches with no rule
  // about reviews, and merges them all the same: there an approval or a request for changes is a
  // rule only where GitHub's verdict blocks the merge ("review required" only a rule makes it say).
  const pullRule = ruled?.pull ?? null;
  const rulesetAsks = (pullRule?.approvals ?? 0) > 0 || pullRule?.codeOwners === true;
  const verdict = gates?.mergeState ?? null;
  const given = gates === null ? undefined : gates.reviewDecision;
  const decision = rulesetAsks || verdict === "blocked" || (given !== "approved" && given !== "changes_requested") ? given : null;
  // Changes requested where GitHub has not said whether that blocks the merge: not known.
  const unsure = decision === null && given === "changes_requested" && verdict !== "clean" && verdict !== "unstable" && verdict !== "has_hooks";
  const people = (gates?.reviews ?? []).filter((review) => review.author !== null && !review.author.bot);
  const onHead = (review: GateReview) => review.sha === null || review.sha === pull.headSha;
  const approvals = people.filter((review) => review.state === "approved");
  const fresh = approvals.filter(onHead);
  const earlier = approvals.filter((review) => !onHead(review));
  // An approval before the latest push does not count where the rules say so.
  const freshOnly = pullRule?.staleDismissed === true || pullRule?.lastPush === true;
  const counted = freshOnly ? fresh : approvals;
  const changes = people.filter((review) => review.state === "changes");
  const asked = gates?.asked ?? [];
  const owners = asked.filter((one) => one.codeOwner);
  const others = asked.filter((one) => !one.codeOwner);
  const needed = Math.max(pullRule?.approvals ?? 0, decision === "review_required" ? 1 : 0);
  const reviewsKnown = gates?.reviews != null;
  const askedKnown = gates?.asked != null;
  const reviewsRuled = decision !== undefined ? decision !== null : needed > 0 || pullRule?.codeOwners === true;
  if (reviewsRuled && decision === undefined && !reviewsKnown) {
    add("approvals", "unknown", "Approvals: not known just now");
  } else if (reviewsRuled) {
    if (decision === "changes_requested" || (decision === undefined && changes.length > 0)) {
      add("changes", "missing", changes.length > 0 ? `Changes requested by ${names(reviewers(changes))}` : "Changes requested");
    } else if (decision === "approved" || (decision === undefined && counted.length >= Math.max(needed, 1) && owners.length === 0)) {
      // GitHub's word may count an approval the parts would not: whoever approved is named.
      const by = counted.length > 0 ? counted : approvals;
      add("approvals", "met", by.length > 0 ? `Approved by ${names(reviewers(by))}` : "Approved");
    } else {
      const counts = needed > 1 && reviewsKnown ? `${counted.length} of ${needed} approvals. ` : "";
      const before = freshOnly && earlier.length > 0 ? `${names(reviewers(earlier))} approved an earlier commit` : null;
      const waits =
        others.length > 0
          ? `Waiting on a review from ${names(others.map(askedName))}${before ? `: ${before}` : ""}`
          : before
            ? `Waiting on a new approval: ${before}`
            : owners.length > 0
              ? null
              : askedKnown
                ? "Waiting on an approval: nobody is asked to review yet"
                : "Waiting on an approval";
      if (waits !== null) add("approvals", "missing", `${counts}${waits}`);
    }
    // Where no ruleset asks for reviews, only GitHub's "review required" says a code owner may be needed.
    if (decision !== "approved" && owners.length > 0 && (rulesetAsks || decision === "review_required")) {
      add("code_owners", "missing", `Waiting on a code owner review from ${names(owners.map(askedName))}`);
    }
  } else if (gates !== null && decision === undefined) {
    add("approvals", "unknown", "Reviews: GitHub did not say what it needs just now");
  } else if (unsure) {
    add("changes", "unknown", `${changes.length > 0 ? `Changes requested by ${names(reviewers(changes))}` : "Changes requested"}: not known if that blocks the merge`);
  }

  // Required checks: the rulesets' and the check runs GitHub marks required, each by its name and,
  // where GitHub ties it to the App that has to report it, that App; each in its worst state. For
  // a check tied to an App only a report known to be that App's satisfies it or fails it: another
  // App's does not count, and one whose App is not known (a commit status never names one) may be
  // that App's or not. Where only such reports are there, the check is not known: GitHub decides,
  // and neither "passed" nor "blocked" is said in its place.
  const rolledChecks = gates?.checks?.list ?? [];
  const appById = new Map(pull.checkList.flatMap((check) => (check.id !== undefined && check.app !== undefined ? [[check.id, check.app] as const] : [])));
  const appOf = (check: { id?: string; app?: number }) => check.app ?? (check.id === undefined ? undefined : appById.get(check.id));
  const wanted = new Map<string, RequiredCheck>();
  for (const one of [
    ...(ruled?.checks?.required ?? []),
    ...rolledChecks.filter((check) => check.required).map((check): RequiredCheck => ({ name: check.name, app: appOf(check) ?? null })),
  ]) {
    wanted.set(`${one.app ?? "any"}:${one.name}`, one);
  }
  if (wanted.size > 0) {
    type Check = { name: string; id?: string; app?: number };
    const counts = (want: RequiredCheck, check: Check) => check.name === want.name && (want.app === null || appOf(check) === want.app);
    const maybe = (want: RequiredCheck, check: Check) => want.app !== null && check.name === want.name && appOf(check) === undefined;
    const stateOf = (want: RequiredCheck): ChecksWord | "unknown" => {
      const now = pull.checkList.filter((check) => counts(want, check)).map((check) => check.state);
      const rolled = rolledChecks.filter((check) => counts(want, check)).map((check) => check.state);
      if (now.length + rolled.length > 0) return worst(now.length > 0 ? now : rolled);
      return [...pull.checkList, ...rolledChecks].some((check) => maybe(want, check)) ? "unknown" : "none";
    };
    const by = (state: ChecksWord | "unknown") => [...new Set([...wanted.values()].filter((want) => stateOf(want) === state).map((want) => want.name))];
    const failed = by("failed");
    const running = by("running");
    const unreported = by("none");
    const notKnown = by("unknown");
    const all = [...new Set([...wanted.values()].map((want) => want.name))];
    if (failed.length > 0) add("checks", "missing", `Required ${failed.length === 1 ? "check" : "checks"} failed: ${names(failed)}`);
    if (running.length > 0) add("checks", "missing", `Required ${running.length === 1 ? "check" : "checks"} still running: ${names(running)}`);
    if (unreported.length > 0) add("checks", "missing", `Required ${unreported.length === 1 ? "check has" : "checks have"} not reported: ${names(unreported)}`);
    if (notKnown.length > 0) {
      add("checks", "unknown", `Required ${notKnown.length === 1 ? "check" : "checks"} ${names(notKnown)}: not known if the right App reported ${notKnown.length === 1 ? "it" : "them"}`);
    }
    if (failed.length + running.length + unreported.length + notKnown.length === 0) add("checks", "met", `Required ${all.length === 1 ? "check" : "checks"} passed: ${names(all)}`);
  } else if (gates !== null && gates.checks === null && !ruled?.checks) {
    add("checks", "unknown", "Required checks: GitHub did not say which just now");
  }

  // Behind the base branch: GitHub's verdict says it, where the rules need it up to date.
  if (verdict === "behind") add("behind", "missing", `Behind ${base}: update the branch on GitHub`);
  else if (ruled?.checks?.strict === true) {
    if (verdict === null || verdict === "unknown") add("behind", "unknown", `Up to date with ${base}: not known just now`);
    else add("behind", "met", `Up to date with ${base}`);
  }

  // Conversations on the code, where a ruleset needs them resolved.
  if (pullRule?.threadsResolved === true) {
    const threads = gates?.threads ?? null;
    if (threads === null) add("conversations", "unknown", "Conversations: not known just now");
    else if (threads.unresolved > 0) {
      add("conversations", "missing", `${threads.unresolved === 1 ? "1 conversation" : `${threads.unresolved} conversations`} not resolved`);
    } else if (!threads.complete) add("conversations", "unknown", "Conversations: not all read");
    else add("conversations", "met", "Conversations resolved");
  }

  // How it is merged: a merge commit where allowed, else squashed, else rebased.
  const settings = gates?.methods ?? null;
  const allowed = (method: MergeMethod) =>
    (settings === null || settings[method]) && (pullRule?.methods == null || pullRule.methods.includes(method)) && !(method === "merge" && ruled?.linear === true);
  const method = METHODS.find(allowed) ?? null;
  if (method === null) add("method", "missing", "GitHub allows no way to merge it here: merge it on GitHub");
  else if (method === "squash") add("method", "met", "Merge commits are off: it is squashed into one commit");
  else if (method === "rebase") add("method", "met", `Merge commits are off: its commits are rebased onto ${base}`);

  // A request for changes is taken as a rule above only from GitHub's "blocked" verdict where no
  // ruleset asks for reviews: the verdict does not say which rule blocks. Where a rule GitHub
  // certainly has already explains the block, the request is said to be what it may be, not the
  // block; the merge waits for that rule all the same, and once it is met, a merge GitHub still
  // blocks has the request as its block again.
  if (!rulesetAsks && verdict === "blocked" && given === "changes_requested" && needs.some((need) => need.state === "missing" && EXPLAINS_A_BLOCK.includes(need.kind))) {
    const at = needs.findIndex((need) => need.kind === "changes" && need.state === "missing");
    if (at >= 0) needs[at] = { kind: "changes", state: "unknown", text: `${needs[at]!.text}: not known if that blocks the merge` };
  }

  // GitHub blocks it for a reason none of the above shows: a rule Autopilot does not read.
  const missing = needs.some((need) => need.state === "missing");
  const other = ruled?.other ?? [];
  if (verdict === "blocked" && !missing) add("other", "missing", "GitHub blocks the merge for another rule of the branch: see it on GitHub");
  else if (other.length > 0 && !missing) {
    if (verdict === null || verdict === "unknown") add("other", "unknown", "Other rules of the branch: not known just now");
    else if (verdict !== "dirty") add("other", "met", "Other rules of the branch are met");
  }

  const first = needs.find((need) => need.state === "missing");
  const emptyRules = ruled !== null && !ruled.pull && !ruled.checks && !ruled.linear && !ruled.queue && ruled.other.length === 0;
  // Nothing is needed, and GitHub said everything it would have to say if something were.
  const said = gates !== null && decision !== undefined && gates.checks !== null && verdict !== null;
  const listed = () => needs.some((need) => !(need.kind === "method" && need.state === "met"));
  // Rules read, none with anything to list, and GitHub lets the merge go: they are met, and said so.
  if (ruled !== null && !emptyRules && said && !listed() && (verdict === "clean" || verdict === "unstable" || verdict === "has_hooks")) {
    needs.unshift({ kind: "other", state: "met", text: "GitHub's merge rules are met" });
  }
  const shown = listed();
  return {
    rules: shown ? "some" : emptyRules && said ? "none" : "unknown",
    needs,
    blocks: first ? `${first.text}.` : null,
    method: method ?? "merge",
  };
}
