import { OWN_TOKEN_UNREADABLE, claudePlanOfSetting, isRecord, type ClaudePlan } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";

/**
 * Which Claude token the task's Claude Code uses (Team, step 3; docs/how-it-works.md, "Whose
 * Claude token a run uses"). The control function decides, and tells the task whose plan it is.
 * For the person's own token, the run's signed token names the person, and the worker asks the
 * control function for that token with it, once, as it starts (POST /runs/claude-token). The
 * worker holds no AWS credentials: the run token reaches its own person's token and no other.
 *
 * The token is kept in this process's memory only: it goes to the relay as the shared one always
 * did (claude-access.ts), never into an environment, and into the log's list of secrets, so no
 * line can carry it.
 *
 * With a shared plan, or no plan said (a task from before), the token is the shared one, which ECS
 * hands every task from the task definition. With a person's plan, the shared one is never used,
 * even when the ask fails: the run is someone's whose plan it is not.
 */

/** Asks the control function for the run's person's token. Throws its refusal, which holds no value. */
export type AskToken = () => Promise<unknown>;

export type ClaudeTokenRead =
  | { ok: true; token: string; plan: ClaudePlan | null; own: boolean }
  | { ok: false; why: string; plan: ClaudePlan | null };

/** What the task was given, read from its environment before the environment is cleared. */
export interface GivenToken {
  /** The shared token, from the task definition. */
  shared: string;
  /** Whose plan, as the control function said it. */
  plan: string | undefined;
}

const COULD_NOT = "The worker could not have the person's own Claude token";

/** Why the ask failed, in plain words: from the refusal's status and its known words only. */
function whyNot(error: unknown): string {
  if (!(error instanceof HttpError)) return `${COULD_NOT}: the control function did not answer.`;
  const said = error.bodySnippet;
  if (said.includes(OWN_TOKEN_UNREADABLE.notAllowed)) {
    return `${COULD_NOT}: this install's control function may not read personal tokens yet. An admin applies the infrastructure change in the install guide.`;
  }
  if (said.includes(OWN_TOKEN_UNREADABLE.gone)) return `${COULD_NOT}: it is no longer kept. They can add it again in Settings, Your account.`;
  if (said.includes(OWN_TOKEN_UNREADABLE.malformed)) return `${COULD_NOT}: it is not kept as Autopilot keeps it. They can save it again in Settings, Your account.`;
  if (said.includes(OWN_TOKEN_UNREADABLE.shared)) return `${COULD_NOT}: the run's token names no person.`;
  if (error.status === 409) return `${COULD_NOT}: the run has ended, or another took its place.`;
  if (error.status === 401) return `${COULD_NOT}: the control function did not take the run's token.`;
  return `${COULD_NOT} (the control function answered ${error.status}).`;
}

/** The token the task uses, and whose plan it is: see the top of this file. */
export async function claudeTokenOf(given: GivenToken, ask: AskToken): Promise<ClaudeTokenRead> {
  const plan = claudePlanOfSetting(given.plan);
  if (plan?.whose !== "person") return { ok: true, token: given.shared, plan, own: false };
  let answer: unknown;
  try {
    answer = await ask();
  } catch (error) {
    return { ok: false, why: whyNot(error), plan };
  }
  const token = isRecord(answer) && typeof answer.token === "string" ? answer.token.trim() : "";
  if (token === "") return { ok: false, why: `${COULD_NOT}: the control function's answer held none.`, plan };
  return { ok: true, token, plan, own: true };
}
