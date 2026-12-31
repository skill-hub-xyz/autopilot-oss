/**
 * What a run's events say about skills and reviews (RunEvent.skillLine and RunEvent.reviewCard),
 * the words the run page shows for them, and their readers. A field that is not well formed is
 * dropped and the event stands, as with every field only shown.
 *
 * Browser-safe.
 */

import { readShownFinding, type ShownFinding } from "./review-findings";
import { PICK_MISSED, isLibraryName, type PickMissed, type SkillOwner, type SkillUse, type SkillWhy } from "./skill-library";
import { MAX_IMPORTED_ON, importLeftOutReason, importLeftOutText, importUsedText, type ImportLeftOut } from "./skill-import";
import { SKILL_FILE_NAME } from "./skills";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The most of each a skill line or a review card carries on an event, in characters, and its most findings. */
export const SKILL_EVENT_LIMITS = { who: 80, findings: 12, title: 160, place: 200, reason: 200 } as const;

/**
 * Which skill a coding run uses and who holds each role: on the `run` event (phase 0) the worker
 * emits once it has placed the skills. The run page's line under the title shows it.
 */
export interface SkillLine extends Omit<SkillUse, "fallback" | "missed"> {
  fallback: string | null;
  missed: { skill: string; why: PickMissed } | null;
  /** Each role as people say it (bindingName): "Opus 5.6 · Max effort", "Codex · High effort". */
  author: string;
  planReviewer: string;
  codeReviewer: string;
  /**
   * The imported skills the run was given, each with its source (owner/name) and commit. The run
   * page names one only once Claude Code used it (an event with its name as `skill`). Left out when none.
   */
  imported?: ImportedGiven[];
  /** The imported skills left out of the run, each with why. Left out when none. */
  importsLeftOut?: { name: string; why: ImportLeftOut }[];
}

export interface ImportedGiven {
  name: string;
  source: string;
  commit: string;
}

/**
 * A review on the run page: on each `review` event (plan, phase 2; code, phase 5), and on the
 * `note` event that settles a code review's findings (`settled`). A review that could not run is
 * a `note` event with `bad`, as today, and no card.
 */
export interface ReviewCard {
  role: "plan" | "code";
  /** The reviewer as people say it. */
  by: string;
  /** The library skill whose rubric it used. */
  rubric: string;
  /** Which review of its kind, from 1. */
  round: number;
  /** The worst first, at most SKILL_EVENT_LIMITS.findings. */
  findings: ShownFinding[];
  /** Findings not carried here. */
  more: number;
  /** True on the note that says what became of every finding: each carries its outcome. */
  settled?: boolean;
}

const WHYS: readonly SkillWhy[] = ["picked", "repository", "default", "none"];
const OWNERS: readonly SkillOwner[] = ["autopilot", "repository", "imported"];
const who = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= SKILL_EVENT_LIMITS.who;
const skillName = (value: unknown): value is string => typeof value === "string" && SKILL_FILE_NAME.test(value);

export function readSkillLine(value: unknown): SkillLine | undefined {
  if (!isRecord(value)) return undefined;
  const { skill, owner, why, fallback, rubric, missed, author, planReviewer, codeReviewer } = value;
  if (skill !== null && !skillName(skill)) return undefined;
  if (owner !== null && !OWNERS.includes(owner as SkillOwner)) return undefined;
  if (!WHYS.includes(why as SkillWhy)) return undefined;
  const fallbackImported = value.fallbackImported === true;
  if (fallback !== null && !(fallbackImported ? skillName(fallback) && !isLibraryName(fallback) : isLibraryName(fallback))) return undefined;
  if (!isLibraryName(rubric)) return undefined;
  let gone: SkillLine["missed"] = null;
  if (missed !== null) {
    if (!isRecord(missed) || !skillName(missed.skill) || !PICK_MISSED.includes(missed.why as PickMissed)) return undefined;
    gone = { skill: missed.skill, why: missed.why as PickMissed };
  }
  if (!who(author) || !who(planReviewer) || !who(codeReviewer)) return undefined;
  // Only shown: a part that is not well formed is dropped, and the line stands.
  const given = readGiven(value.imported);
  const leftOut = readLeftOut(value.importsLeftOut);
  return {
    ...(given ? { imported: given } : {}),
    ...(leftOut ? { importsLeftOut: leftOut } : {}),
    skill: skill as string | null,
    owner: owner as SkillOwner | null,
    why: why as SkillWhy,
    fallback: fallback as string | null,
    ...(fallbackImported && fallback !== null ? { fallbackImported: true as const } : {}),
    rubric,
    missed: gone,
    author,
    planReviewer,
    codeReviewer,
  };
}

const SOURCE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const LEFT_OUT: readonly ImportLeftOut[] = ["relay", "copy", "repository", "autopilot", "removed", "unread"];

function readGiven(value: unknown): ImportedGiven[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IMPORTED_ON) return undefined;
  const out: ImportedGiven[] = [];
  for (const one of value) {
    if (!isRecord(one) || !skillName(one.name) || typeof one.source !== "string" || !SOURCE.test(one.source)) return undefined;
    if (typeof one.commit !== "string" || !/^[0-9a-f]{40}$/.test(one.commit)) return undefined;
    out.push({ name: one.name, source: one.source, commit: one.commit });
  }
  return out;
}

function readLeftOut(value: unknown): SkillLine["importsLeftOut"] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IMPORTED_ON) return undefined;
  const out: NonNullable<SkillLine["importsLeftOut"]> = [];
  for (const one of value) {
    if (!isRecord(one) || !skillName(one.name) || !LEFT_OUT.includes(one.why as ImportLeftOut)) return undefined;
    out.push({ name: one.name, why: one.why as ImportLeftOut });
  }
  return out;
}

/**
 * The run page's sentences on imported skills: each left out, by why, then each the run used
 * (a skill event names it). Empty when there is nothing to say.
 */
export function importSentences(
  line: Pick<SkillLine, "imported" | "importsLeftOut"> & Partial<Pick<SkillLine, "skill" | "owner" | "missed">>,
  usedSkills: readonly string[],
): string[] {
  const out: string[] = [];
  // A picked import that was left out is said once, as the missed pick.
  const missed = line.missed?.skill;
  for (const why of LEFT_OUT) {
    const names = (line.importsLeftOut ?? []).filter((one) => one.why === why && one.name !== missed).map((one) => one.name);
    if (names.length > 0) out.push(importLeftOutText(names, why));
  }
  // The import the run loads first is said by the line itself (skillLineText).
  const first = line.owner === "imported" ? line.skill : null;
  for (const given of line.imported ?? []) {
    if (usedSkills.includes(given.name) && given.name !== first) out.push(importUsedText(given));
  }
  return out;
}

/** The sentence a pick that was not used is said with, first on the line. */
export function missedText(missed: NonNullable<SkillLine["missed"]>): string {
  const { skill, why } = missed;
  switch (why) {
    case "off":
      return `The skill ${skill} picked for this ticket is switched off for this repository.`;
    case "gone":
      return `The skill ${skill} picked for this ticket is not available.`;
    case "removed":
      return `The imported skill ${skill} picked for this ticket was removed from the library.`;
    default:
      return `The imported skill ${skill} picked for this ticket was left out: ${importLeftOutReason(why, true)}`;
  }
}

export function readReviewCard(value: unknown): ReviewCard | undefined {
  if (!isRecord(value)) return undefined;
  const { role, by, rubric, round, findings, more, settled } = value;
  if (role !== "plan" && role !== "code") return undefined;
  if (!who(by) || !isLibraryName(rubric)) return undefined;
  if (typeof round !== "number" || !Number.isInteger(round) || round < 1 || round > 9) return undefined;
  if (typeof more !== "number" || !Number.isInteger(more) || more < 0 || more > 1_000) return undefined;
  if (!Array.isArray(findings) || findings.length > SKILL_EVENT_LIMITS.findings) return undefined;
  const read: ShownFinding[] = [];
  for (const entry of findings) {
    const finding = readShownFinding(entry, SKILL_EVENT_LIMITS);
    if (finding === null) return undefined;
    read.push(finding);
  }
  if (settled !== undefined && typeof settled !== "boolean") return undefined;
  return { role, by, rubric, round, findings: read, more, ...(settled ? { settled: true } : {}) };
}

/** A review card cut to fit an event: the worst findings first, the rest counted. */
export function fitReviewCard(card: ReviewCard): ReviewCard {
  const order = ["critical", "high", "medium", "low"];
  const sorted = card.findings
    .map((finding, i) => ({ finding, i }))
    .sort((a, b) => order.indexOf(a.finding.severity) - order.indexOf(b.finding.severity) || a.i - b.i)
    .map(({ finding }) => finding);
  const kept = sorted.slice(0, SKILL_EVENT_LIMITS.findings).map((finding) => ({
    ...finding,
    title: finding.title.length > SKILL_EVENT_LIMITS.title ? `${finding.title.slice(0, SKILL_EVENT_LIMITS.title - 1)}…` : finding.title,
    place: finding.place.length > SKILL_EVENT_LIMITS.place ? `…${finding.place.slice(finding.place.length - SKILL_EVENT_LIMITS.place + 1)}` : finding.place,
    ...(finding.reason !== undefined && finding.reason.length > SKILL_EVENT_LIMITS.reason
      ? { reason: `${finding.reason.slice(0, SKILL_EVENT_LIMITS.reason - 1)}…` }
      : {}),
  }));
  return { ...card, findings: kept, more: card.more + (sorted.length - kept.length) };
}

/**
 * The run page's line on the skill, in two sentences: which skill, and who does what.
 *
 *   Uses Autopilot's skill ap-feature.
 *   Written by Opus 5.6 · Max effort. Plan reviewed by Codex · High effort, code reviewed by
 *   Codex · High effort, with ap-feature's rubrics.
 *
 * A picked skill that is not used is said first.
 */
export function skillLineText(line: SkillLine): string {
  const missed = line.missed ? `${missedText(line.missed)} ` : "";
  const given = line.owner === "imported" ? (line.imported ?? []).find((one) => one.name === line.skill) : undefined;
  const uses =
    line.why === "repository"
      ? `Claude uses the repository's skill that fits${line.fallback ? `, or else ${line.fallbackImported ? "the imported skill" : "Autopilot's"} ${line.fallback}` : ""}.`
      : line.skill === null
        ? "Uses no skill."
        : line.owner === "autopilot"
          ? `Uses Autopilot's skill ${line.skill}.`
          : line.owner === "imported"
            ? given
              ? importUsedText(given)
              : `Uses the imported skill ${line.skill}.`
            : `Uses the repository's skill ${line.skill}.`;
  const reviews =
    line.planReviewer === line.codeReviewer
      ? `Plan and code reviewed by ${line.planReviewer}`
      : `Plan reviewed by ${line.planReviewer}, code reviewed by ${line.codeReviewer}`;
  return `${missed}${uses} Written by ${line.author}. ${reviews}, with ${line.rubric}'s rubrics.`;
}

/** A review card's title: "Plan review by Codex · High effort", "Code review by Codex · High effort, second round". */
export function reviewCardTitle(card: Pick<ReviewCard, "role" | "by" | "round" | "settled">): string {
  if (card.settled) return `What became of the code review's findings`;
  const rounds = ["", ", second round", ", third round"];
  return `${card.role === "plan" ? "Plan" : "Code"} review by ${card.by}${rounds[card.round - 1] ?? `, round ${card.round}`}`;
}
