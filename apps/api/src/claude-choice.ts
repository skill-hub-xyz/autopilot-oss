import {
  DEFAULT_CLAUDE,
  RUN_ID,
  isClaudeEffort,
  isClaudeModel,
  isRecord,
  isSkillName,
  readRunSkills,
  type ClaudeChoice,
  type RunSkills,
} from "@autopilot/core";
import { safeReason } from "./errors";
import type { Deps, ObjectStorePort } from "./ports";
import type { ConditionalObjects } from "./web/settings/lease";
import { keptSkillsOf } from "./resume";
import { runSkillsFor, skillsFor } from "./skill-settings";

/**
 * The model and effort a ticket's runs use, and the repository's skill they load first if one
 * was picked, as the person who sent it picked them on the Send sheet: one JSON document per
 * ticket in the bucket. Its plan, each part and any try again use
 * the same pick, until the ticket is sent again. A ticket nobody picked for, such as one
 * labelled in Linear, has none, and its runs use the default: Opus 5.5 at max.
 */
export const claudeChoiceKey = (ticketKey: string) => `config/claude/${ticketKey}.json`;

/**
 * The pick a send asks for: the default for what it leaves out. Null when it names a model or
 * an effort that a person may not pick, or a skill by a name no skill can have. No skill, or a
 * null one, is Autopilot's call. Whether the repository has the skill is the worker's to see,
 * on the commit it works from.
 */
export function pickIn(body: unknown): ClaudeChoice | null {
  const asked = isRecord(body) ? body : {};
  // Only what is left out takes the default: a null is no model.
  const model = asked.model === undefined ? DEFAULT_CLAUDE.model : asked.model;
  const effort = asked.effort === undefined ? DEFAULT_CLAUDE.effort : asked.effort;
  if (!isClaudeModel(model) || !isClaudeEffort(effort)) return null;
  if (asked.skill === undefined || asked.skill === null) return { model, effort };
  return isSkillName(asked.skill) ? { model, effort, skill: asked.skill } : null;
}

/** Whether a pick is the default: the model and effort a run takes when nothing is kept, and no skill. */
export const isDefaultPick = (choice: ClaudeChoice): boolean =>
  choice.model === DEFAULT_CLAUDE.model && choice.effort === DEFAULT_CLAUDE.effort && choice.skill === undefined;

/** Whether this deployment can keep a pick at all: without a bucket there is nowhere to keep it. */
export const keepsPicks = (deps: Deps): boolean => (deps.ui?.objects ?? null) !== null;

/**
 * How long a send holds its ticket's pick while it puts the label on: the record names it until
 * then (`sending`), and another send that finds it there answers that the ticket is sent. A send
 * lets go once the label is on, or could not be put on; one that stopped half-way is let go by
 * the clock. Far longer than a send takes, and short enough that nothing waits on it for long.
 */
export const SEND_CLAIM_MS = 60_000;

/** A send's hold on the ticket's pick (pickSlot). */
export interface PickSlot {
  /** Another send of the ticket holds it now: this one is answered as sent already. */
  held: boolean;
  /**
   * Keeps the pick, with who sent it and when, over the version read: null when another send
   * kept one first. With it, how to let go, which never throws. Throws what the bucket throws.
   */
  keep(choice: ClaudeChoice, login: string): Promise<{ letGo(): Promise<void> } | null>;
}

/**
 * Reads the ticket's pick for a send, before the send reads the ticket: two sends at the same
 * moment then cannot both find the ticket free and both keep their pick. One write wins over
 * the version both read, and the other is told the ticket is sent; one that reads after the
 * winner wrote finds the winner's hold, or, the hold over, the label. Not a lock: nothing is left
 * that the clock does not end. A bucket without conditional writes keeps the pick with a plain
 * write, as before; without a bucket there is nothing to keep (the send refuses any pick but the
 * default first).
 */
export async function pickSlot(deps: Deps, ticketKey: string): Promise<PickSlot> {
  const objects = (deps.ui?.objects ?? null) as (ObjectStorePort & Partial<ConditionalObjects>) | null;
  const key = claudeChoiceKey(ticketKey);
  const record = (choice: ClaudeChoice, login: string) => ({
    v: 1,
    model: choice.model,
    effort: choice.effort,
    ...(choice.skill ? { skill: choice.skill } : {}),
    by: login,
    at: new Date(deps.now()).toISOString(),
  });
  const free = { letGo: async () => undefined };
  if (!objects) return { held: false, keep: async () => free };
  if (typeof objects.getJsonTagged !== "function" || typeof objects.putJsonIf !== "function") {
    return { held: false, keep: async (choice, login) => (await objects.putJson(key, record(choice, login)), free) };
  }
  const writes = objects as ConditionalObjects;
  const read = await writes.getJsonTagged(key);
  const until = read && isRecord(read.value) && typeof read.value.sending === "string" ? Date.parse(read.value.sending) : NaN;
  return {
    held: until > deps.now(),
    keep: async (choice, login) => {
      const kept = record(choice, login);
      const sending = new Date(deps.now() + SEND_CLAIM_MS).toISOString();
      const etag = await writes.putJsonIf(key, { ...kept, sending }, read === null ? { ifNoneMatch: "*" } : { ifMatch: read.etag });
      if (etag === null) return null;
      return {
        letGo: async () => {
          try {
            await writes.putJsonIf(key, kept, { ifMatch: etag });
          } catch (error) {
            deps.recent.note("POST /api/send", `the hold on ${ticketKey}'s pick ends by itself: ${safeReason(error)}`);
          }
        },
      };
    },
  };
}

/** A Send this long before a run's start is taken as what started it: a later run of the ticket was started some other way. */
export const SENT_WITHIN_MS = 60 * 60_000;

/**
 * Who pressed Send for the run starting now, and when, from the pick the Send kept. Null when the
 * ticket was labelled in Linear, the Send was long before (a later run of the ticket, a restart),
 * or it cannot be read.
 */
export async function sentOf(deps: Deps, ticketKey: string): Promise<{ by: string; at: number } | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects) return null;
  try {
    const kept = await objects.getJson(claudeChoiceKey(ticketKey));
    if (!isRecord(kept) || typeof kept.by !== "string" || typeof kept.at !== "string") return null;
    const at = Date.parse(kept.at);
    const now = deps.now();
    return Number.isFinite(at) && at <= now && now - at <= SENT_WITHIN_MS ? { by: kept.by, at } : null;
  } catch (error) {
    deps.recent.note("launch", `who sent ${ticketKey} could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * What a ticket's run uses: its pick, or the default when there is none. A pick that cannot be
 * read does not hold the run back: it runs on the default, and the self-check says why.
 */
export async function choiceFor(deps: Deps, ticketKey: string): Promise<ClaudeChoice> {
  return (await keptChoiceFor(deps, ticketKey)) ?? { ...DEFAULT_CLAUDE };
}

/** The ticket's own pick, as kept. Null when nobody picked, or it cannot be read. */
async function keptChoiceFor(deps: Deps, ticketKey: string): Promise<ClaudeChoice | null> {
  const objects = deps.ui?.objects ?? null;
  if (objects) {
    try {
      const kept = await objects.getJson(claudeChoiceKey(ticketKey));
      if (isRecord(kept) && isClaudeModel(kept.model) && isClaudeEffort(kept.effort)) {
        return { model: kept.model, effort: kept.effort, ...(isSkillName(kept.skill) ? { skill: kept.skill } : {}) };
      }
    } catch (error) {
      deps.recent.note("launch", `the model picked for ${ticketKey} could not be read: ${safeReason(error)}`);
    }
  }
  return null;
}

/**
 * What a coding run of the ticket in `repo` uses. The ticket's pick wins. With none (a ticket
 * labelled in Linear, a held ticket that starts by itself, a Security fix ticket), the
 * repository's author binding in Settings → Skills writes: the product's default until someone
 * changes it. A run that picks up the session of run `resumes` keeps the author that run went
 * by, when it kept its skills (resume.ts), as it keeps the rest of them.
 */
export async function runChoiceFor(deps: Deps, ticketKey: string, repo: string, resumes?: string): Promise<ClaudeChoice> {
  const picked = await keptChoiceFor(deps, ticketKey);
  if (picked !== null) return picked;
  const kept = resumes === undefined ? undefined : await keptSkillsOf(deps, resumes);
  const { model, effort } = (kept ?? (await skillsFor(deps, repo))).bindings.author;
  return isClaudeModel(model) && isClaudeEffort(effort) ? { model, effort } : { ...DEFAULT_CLAUDE };
}

/**
 * A coding run's settings, read once as it is started and kept with the run, beside its session
 * (docs/how-it-works.md): the skills, reviewers, invariants and repository copy its input gives,
 * and the author its task was started with. A save in Settings → Skills between the start and the
 * worker's input then holds from the next run, as Settings says, and a run that goes on from this
 * one's session goes by the same settings, wherever it picks the session up from.
 */
export const runSettingsKey = (runId: string) => `transcripts/sessions/${runId}/settings.json`;

export interface RunSettings {
  /** The run whose settings these are: the run itself, or the run whose session it goes on from. */
  of: string;
  skills: RunSkills;
  /** What the task was started with (claudeEnvironment). */
  claude: ClaudeChoice;
  /** The ticket's own pick chose the author, not a run before or the repository's binding. */
  picked: boolean;
  /**
   * Where the run was started, as its start note says it: kept so that a later pass that finds
   * the task started writes the note the first pass would have (launch.ts). Left out by a run
   * from before.
   */
  start?: RunStart;
}

/** A coding run's branch, the session it picks up and the pull request it adds to, as settled at its start. */
export interface RunStart {
  branch: string;
  resumes?: string;
  addsTo?: { url: string; sha: string | null };
}

const PULL_URL = /^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/[1-9]\d{0,8}$/;

/** A kept start, when it reads as one. */
function readRunStart(value: unknown): RunStart | undefined {
  if (!isRecord(value) || typeof value.branch !== "string" || value.branch === "") return undefined;
  if (value.resumes !== undefined && (typeof value.resumes !== "string" || !RUN_ID.test(value.resumes))) return undefined;
  let addsTo: RunStart["addsTo"];
  if (value.addsTo !== undefined) {
    const adds = value.addsTo;
    if (!isRecord(adds) || typeof adds.url !== "string" || !PULL_URL.test(adds.url)) return undefined;
    if (adds.sha !== null && (typeof adds.sha !== "string" || !/^[0-9a-f]{40}$/.test(adds.sha))) return undefined;
    addsTo = { url: adds.url, sha: adds.sha };
  }
  return { branch: value.branch, ...(value.resumes ? { resumes: value.resumes } : {}), ...(addsTo ? { addsTo } : {}) };
}

interface RunSettingsRecord extends RunSettings {
  v: 1;
  runId: string;
  issueId: string;
  repo: string;
}

/** A kept record of run `runId`'s settings, when it is one, of that ticket and repository. */
function readRunSettings(value: unknown, runId: string, issueId: string, repo: string): RunSettings | null {
  if (!isRecord(value) || value.v !== 1 || value.runId !== runId || value.issueId !== issueId || value.repo !== repo) return null;
  const skills = readRunSkills(value.skills);
  const claude = isRecord(value.claude) ? value.claude : null;
  if (!skills || !claude || !isClaudeModel(claude.model) || !isClaudeEffort(claude.effort)) return null;
  if (typeof value.of !== "string" || !RUN_ID.test(value.of) || typeof value.picked !== "boolean") return null;
  const start = readRunStart(value.start);
  return {
    of: value.of,
    skills,
    claude: { model: claude.model, effort: claude.effort, ...(isSkillName(claude.skill) ? { skill: claude.skill } : {}) },
    picked: value.picked,
    ...(start ? { start } : {}),
  };
}

/** Run `runId`'s settings as kept when it started. Null when none are kept (a run from before), or they cannot be read. */
export async function runSettingsOf(deps: Deps, run: { runId: string; issueId: string; repo: string }): Promise<RunSettings | null> {
  const objects = deps.ui?.objects ?? null;
  if (!objects || !RUN_ID.test(run.runId)) return null;
  try {
    return readRunSettings(await objects.getJson(runSettingsKey(run.runId)), run.runId, run.issueId, run.repo);
  } catch (error) {
    deps.recent.note("launch", `the settings of run ${run.runId} could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * The settings a coding run starts with, read once and kept (runSettingsKey): its own, when this
 * very run was started before and kept them. Otherwise, for a run that goes on from run
 * `resumes`, that run's skills and author, as kept with it as it started or with its session;
 * else the repository's settings now. The ticket's pick of a model wins, as runChoiceFor says.
 * Kept before the task starts, once: written only where there is none, and a pass that finds
 * another pass kept them first goes by those. A bucket that will not keep them leaves the input to
 * read the settings as they are, as for a run from before. `start` is kept with them: where the run starts.
 */
export async function settingsForRun(
  deps: Deps,
  run: { runId: string; issueId: string; ticketKey: string; repo: string },
  resumes?: string,
  start?: RunStart,
): Promise<RunSettings> {
  const own = await runSettingsOf(deps, run);
  if (own) return own;
  const picked = await keptChoiceFor(deps, run.ticketKey);
  const before = resumes === undefined ? null : await runSettingsOf(deps, { ...run, runId: resumes });
  const keptSkills = before ? undefined : resumes === undefined ? undefined : await keptSkillsOf(deps, resumes);
  const skills = before?.skills ?? keptSkills ?? (await runSkillsFor(deps, run.repo, picked?.skill));
  const { model, effort } = before?.claude ?? skills.bindings.author;
  const claude: ClaudeChoice = picked ?? (isClaudeModel(model) && isClaudeEffort(effort) ? { model, effort } : { ...DEFAULT_CLAUDE });
  const settings: RunSettings = {
    of: resumes !== undefined && (before || keptSkills) ? resumes : run.runId,
    skills,
    claude,
    picked: picked !== null,
    ...(start ? { start } : {}),
  };
  const objects = (deps.ui?.objects ?? null) as (ObjectStorePort & Partial<ConditionalObjects>) | null;
  if (objects && RUN_ID.test(run.runId)) {
    const record: RunSettingsRecord = { v: 1, runId: run.runId, issueId: run.issueId, repo: run.repo, ...settings };
    try {
      if (typeof objects.putJsonIf !== "function") {
        // A bucket without conditional writes keeps them as before: the last pass's write stays.
        await objects.putJson(runSettingsKey(run.runId), record);
      } else if ((await objects.putJsonIf(runSettingsKey(run.runId), record, { ifNoneMatch: "*" })) === null) {
        // Another pass for this run kept its settings first: every pass goes by those, so the
        // task, its input and its start note agree whichever pass ECS takes. A read that fails is
        // tried again after 200, 400 and 800 ms: 1.4 s in all, well inside the function's 60 s.
        // Never read, this pass goes by its own: failing it would lose the start (start.ts tells
        // the ticket it could not start), so the self-check is told the two may disagree.
        for (const wait of [0, 200, 400, 800]) {
          if (wait > 0) await deps.sleep(wait);
          const first = await runSettingsOf(deps, run);
          if (first) return first;
        }
        deps.recent.note("launch", `the settings run ${run.runId} keeps could not be read, so this start goes by its own, which may differ from them`);
      }
    } catch (error) {
      deps.recent.note("launch", `the settings of run ${run.runId} could not be kept, so its input reads them as they are then: ${safeReason(error)}`);
    }
  }
  return settings;
}

/** How the worker is told the pick: see claudeChoiceOf in apps/worker/src/claude.ts. */
export const claudeEnvironment = (choice: ClaudeChoice): Record<string, string> => ({
  AUTOPILOT_CLAUDE_MODEL: choice.model,
  AUTOPILOT_CLAUDE_EFFORT: choice.effort,
  ...(choice.skill ? { AUTOPILOT_CLAUDE_SKILL: choice.skill } : {}),
});
