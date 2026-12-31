import { createHash } from "node:crypto";
import { hmacSha256, isRecord, safeEqual } from "./hmac";
import { ASK_LIMITS, REPO_QUESTION, type AnswerRecord, type AskOption, type PendingAsk } from "./ask";
import { MAX_REPOSITORIES, repoByKey, repoFullName, repositories, type RepoTarget } from "./repos";
import type { RepoKey } from "./web";

/**
 * A ticket whose title names no repository has its repositories checked before anything is
 * written. The check (a "plan" run, by its old name) looks over the repositories Autopilot works
 * on and says which of them the ticket needs, in what order, and a line or two on each one's
 * part. Each part then gets a normal coding run and a pull request of its own. The check does
 * not design the change and asks nothing about the task: what the ticket leaves open it passes
 * on with the part (`askAbout`), and that part's coding run asks it, with choices.
 *
 * A plan names a repository once at most: a ticket has one branch name, so it can have one
 * pull request in each repository.
 */
export interface PlanPart {
  repo: RepoKey;
  /** That repository's part, in a sentence or two, written for an agent that sees only it. */
  task: string;
  /**
   * What the ticket leaves open for this part, which the coding run should ask the person
   * about: a decision nobody made, a number nobody gave. Left out when there is nothing.
   */
  askAbout?: string[];
}

export interface Plan {
  /** What the ticket needs and why these repositories, in a few sentences. */
  summary: string;
  /** In the order they are done and merged. */
  parts: PlanPart[];
  /** What the ticket needs that Autopilot does not do: infrastructure, a console, an asset. */
  outside: string[];
}

/** A plan has a part in each repository at most: no more than Autopilot ever works on. */
export const MAX_PLAN_PARTS = MAX_REPOSITORIES;
export const MAX_PLAN_SUMMARY_CHARS = 1_500;
export const MAX_PLAN_TASK_CHARS = 2_400;
export const MAX_PLAN_OUTSIDE = 8;
export const MAX_PLAN_OUTSIDE_CHARS = 300;
/** What a part passes on for its coding run to ask about: a few short points. */
export const MAX_PLAN_ASK_ABOUT = 4;
export const MAX_PLAN_ASK_ABOUT_CHARS = 300;

const cut = (text: string, maxChars: number) =>
  text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;

/**
 * Reads a plan that came from outside: from the planning agent, or from a worker. Returns
 * the plan with its texts cut to size, or a sentence saying what is wrong with it.
 */
export function readPlan(value: unknown): Plan | string {
  if (!isRecord(value)) return "the plan must be an object";
  const { parts, outside, summary } = value;
  if (!Array.isArray(parts) || parts.length === 0) return "the plan names no repository";
  // Each part names a repository Autopilot works on, once: there are never more parts than those.
  if (parts.length > MAX_PLAN_PARTS) return "the plan has more parts than there are repositories";

  const seen = new Set<string>();
  const read: PlanPart[] = [];
  for (const part of parts) {
    if (!isRecord(part)) return "a part of the plan is not an object";
    const target = repoByKey(part.repo);
    if (!target) return "a part of the plan names a repository Autopilot does not work on";
    if (seen.has(target.key)) return `the plan names ${target.name} twice`;
    seen.add(target.key);
    if (typeof part.task !== "string" || part.task.trim() === "") {
      return `the plan does not say what to do in ${target.name}`;
    }
    if (part.askAbout !== undefined && !Array.isArray(part.askAbout)) {
      return `what to ask about in ${target.name} must be a list`;
    }
    const askAbout = ((part.askAbout as unknown[] | undefined) ?? [])
      .filter((item): item is string => typeof item === "string" && item.trim() !== "")
      .slice(0, MAX_PLAN_ASK_ABOUT)
      .map((item) => cut(item.trim().replace(/\s+/g, " "), MAX_PLAN_ASK_ABOUT_CHARS));
    read.push({
      repo: target.key,
      task: cut(part.task.trim(), MAX_PLAN_TASK_CHARS),
      ...(askAbout.length > 0 ? { askAbout } : {}),
    });
  }

  if (outside !== undefined && !Array.isArray(outside)) return "outside must be a list";
  return {
    summary: cut(typeof summary === "string" ? summary.trim() : "", MAX_PLAN_SUMMARY_CHARS),
    parts: read,
    outside: ((outside as unknown[] | undefined) ?? [])
      .filter((item): item is string => typeof item === "string" && item.trim() !== "")
      .slice(0, MAX_PLAN_OUTSIDE)
      .map((item) => cut(item.trim().replace(/\s+/g, " "), MAX_PLAN_OUTSIDE_CHARS)),
  };
}

/**
 * The plan as Autopilot keeps it. Autopilot has no database, so the plan is kept where
 * everything else is: in its own comment on the ticket. The comment shows the plan in words
 * for people, and carries this record for Autopilot itself.
 */
export interface PlanRecord {
  v: 1;
  /** Linear issue UUID. A record copied to another ticket is not that ticket's plan. */
  issueId: string;
  /** The planning run that made it. */
  runId: string;
  plan: Plan;
}

/** How a record begins. Nothing else on a ticket does. */
export const PLAN_RECORD_PREFIX = "autopilot-plan-1.";

/**
 * Signed with the key that signs run tokens, over other words: a record is shown on the
 * ticket for everyone to read, so it must never pass for a run token, and a run token must
 * never pass for a record.
 */
const signature = (payload: string, key: string) =>
  hmacSha256(key, `autopilot plan record\n${payload}`).toString("base64url");

/**
 * The record as one word of letters, digits, "-", "_" and ".". Whatever a comment goes
 * through on its way to Linear and back, such a word arrives as it left.
 */
export function signPlanRecord(record: PlanRecord, key: string): string {
  const payload = Buffer.from(JSON.stringify(record), "utf8").toString("base64url");
  return `${PLAN_RECORD_PREFIX}${payload}.${signature(payload, key)}`;
}

/** The payload, a dot, and the 43 characters of a SHA-256 signature. White space may sit anywhere. */
const RECORD_WORD = /^\s*((?:[A-Za-z0-9_-]\s*)+)\.((?:\s*[A-Za-z0-9_-]){43})/;

/**
 * Finds a record in a text and returns it when it is intact. Null when there is none, or
 * when it was changed. White space inside the record is ignored: a long word may come back
 * broken over several lines.
 *
 * The last record in the text is the one that counts. In Autopilot's comment the record
 * comes after the plan in words, and those words are the planning agent's: whatever they
 * hold, they cannot stand in for the record or hide it.
 */
export function readPlanRecord(text: string, key: string): PlanRecord | null {
  const at = text.lastIndexOf(PLAN_RECORD_PREFIX);
  if (at === -1) return null;
  // The signature has a fixed length, so the record ends where it ends, whatever follows.
  const word = RECORD_WORD.exec(text.slice(at + PLAN_RECORD_PREFIX.length, at + 200_000));
  if (!word) return null;
  const payload = word[1]!.replace(/\s+/g, "");
  const signed = word[2]!.replace(/\s+/g, "");
  if (!safeEqual(Buffer.from(signature(payload, key)), Buffer.from(signed))) return null;

  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1) return null;
  if (typeof value.issueId !== "string" || !value.issueId) return null;
  if (typeof value.runId !== "string" || !RUN_ID.test(value.runId)) return null;
  const plan = readPlan(value.plan);
  if (typeof plan === "string") return null;
  return { v: 1, issueId: value.issueId, runId: value.runId, plan };
}

export const RUN_ID = /^[0-9a-f]{12}$/;

/**
 * The id of the run for one part of a plan, and the token that makes ECS start it once.
 *
 * `chain` is the run that set the parts going: the planning run, or the run of a later
 * request that carries on a plan which stopped halfway. The same chain and part always give
 * the same id, so a job that arrives twice starts nothing twice.
 */
export function partRun(
  chain: string,
  part: number,
  issueId: string,
): { runId: string; digest: string } {
  const digest = createHash("sha256").update(`part\n${chain}\n${part}\n${issueId}`).digest("hex");
  return { runId: digest.slice(0, 12), digest };
}

// --- the repository check -----------------------------------------------------------------

// The model and effort the check runs on is CHECK_CLAUDE, beside the models in claude.ts.


/** A repository the check thinks the ticket may need, and why, when it cannot tell which. */
export interface RepoCandidate {
  repo: RepoKey;
  why: string;
}

/** How long a candidate's line on why may be: an option's description. */
export const MAX_CANDIDATE_WHY = ASK_LIMITS.description;

/** A repository's label as it was before labels were told apart: its full name, or its name, cut, when that is too long. */
function plainLabel(target: Pick<RepoTarget, "owner" | "name">): string {
  const full = repoFullName(target);
  return full.length <= ASK_LIMITS.label ? full : target.name.slice(0, ASK_LIMITS.label);
}

/**
 * A repository as an option is labelled: its full name, or its name when that is too long. When
 * another repository Autopilot works on would have the same label, as the question's reader sees
 * labels (two long names alike over the label's length, or one long name under two owners), its
 * short name tells them apart: "name (key)", the name cut to fit. Short names are each their own,
 * and a plain label has no space, so no two repositories ever share a label.
 */
export function repoLabel(target: Pick<RepoTarget, "owner" | "name" | "key">, among: readonly RepoTarget[] = repositories()): string {
  const plain = plainLabel(target);
  const shared = among.some((other) => other.key !== target.key && plainLabel(other).toLowerCase() === plain.toLowerCase());
  if (!shared) return plain;
  const told = ` (${target.key})`;
  return `${target.name.slice(0, ASK_LIMITS.label - told.length)}${told}`;
}

/**
 * The repository an option's label names: by its label now, or else by the label it had before
 * labels were told apart, when only one repository has that one (a question kept before).
 */
function repoOfLabel(label: string): RepoTarget | undefined {
  const list = repositories();
  const now = list.find((each) => repoLabel(each, list) === label);
  if (now) return now;
  const before = list.filter((each) => plainLabel(each) === label);
  return before.length === 1 ? before[0] : undefined;
}

/**
 * The check's question, as a session's question left for later is kept: one question, its
 * options the candidate repositories (2 to 4, each with its line on why), more than one may be
 * picked. Candidates that name no repository Autopilot works on are left out; with fewer than
 * two left, the other repositories fill in. Null when there are not two repositories to offer.
 */
export function repoAskOf(input: {
  runId: string;
  ticket: string;
  candidates: readonly RepoCandidate[];
  nowMs: number;
}): PendingAsk | null {
  const options: AskOption[] = [];
  const seen = new Set<string>();
  const add = (target: RepoTarget | undefined, why: string) => {
    if (!target || seen.has(target.key) || options.length >= ASK_LIMITS.options) return;
    seen.add(target.key);
    const description = why.replace(/\s+/g, " ").trim();
    options.push({
      label: repoLabel(target),
      ...(description ? { description: cut(description, ASK_LIMITS.description) } : {}),
    });
  };
  for (const candidate of input.candidates) add(repoByKey(candidate.repo), candidate.why);
  if (options.length < ASK_LIMITS.minOptions) for (const target of repositories()) add(target, target.what);
  if (options.length < ASK_LIMITS.minOptions) return null;
  const at = new Date(input.nowMs).toISOString();
  return {
    v: 1,
    askId: `a${createHash("sha256").update(`repo check\n${input.runId}`).digest("hex").slice(0, 12)}`,
    kind: "questions",
    questions: [{ question: REPO_QUESTION, header: "Repository", options, multiSelect: true }],
    runId: input.runId,
    askedAt: at,
    waitUntil: at,
    parkedAt: at,
    ticket: input.ticket,
  };
}

/** The person's pick, as the next check is given it. */
export interface RepoChoice {
  /** The repositories picked, in the order they were offered. */
  repos: RepoKey[];
  /** What the person wrote in their own words, when they did. */
  words?: string;
  by: string;
}

/**
 * The person's answer to the check's question, as the repositories it names. Null when the ask
 * is not the check's question.
 */
export function repoChoiceOf(ask: PendingAsk, record: AnswerRecord): RepoChoice | null {
  if (ask.kind !== "questions" || ask.questions.length !== 1 || ask.questions[0]!.question !== REPO_QUESTION) return null;
  if (record.answer.kind !== "questions") return null;
  const one = record.answer.answers[0];
  if (!one) return null;
  const repos: RepoKey[] = [];
  for (const label of one.picked) {
    const target = repoOfLabel(label);
    if (target && !repos.includes(target.key)) repos.push(target.key);
  }
  if (repos.length === 0 && one.own === undefined) return null;
  return { repos, ...(one.own !== undefined ? { words: one.own } : {}), by: record.by };
}

/**
 * How a check's account begins when it asks which repository: as a session's questions begin,
 * so the ticket's pages read its question as Claude's (home.ts's ASKS).
 */
export const CHECK_ASKS = "Claude Code needs answers before it can choose the repository.";
