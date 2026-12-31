import type { SignInKind } from "./usage-view";

/**
 * Whose Claude plan a run uses (Team, step 3; docs/how-it-works.md, "Whose Claude token a run
 * uses"). A Claude plan is one person's, so each person's runs count against their own.
 *
 * - "person": the run's person saved their own Claude token in Settings, Your account. It is kept
 *   in a secret of its own, one per person, that only the control function reads. The run's token
 *   names the person; the worker asks for its token with it once, at start (CLAUDE_TOKEN_ROUTE),
 *   and keeps it in memory only. A run's token gets its own person's, and nobody else's.
 * - "shared": the token in Settings, Connectors, which ECS hands every task through the task
 *   definition: for runs of the person who saved it, and for runs that have no person.
 *
 * The control function tells the worker which it is (CLAUDE_PLAN_ENV), and the worker hands it in
 * with what it used, so the usage of each plan can be told apart. Browser-safe.
 */
export type ClaudePlan = { whose: "person"; person: number; login: string | null } | { whose: "shared" };

/** Where a worker asks for its person's own Claude token, with its run's token. */
export const CLAUDE_TOKEN_ROUTE = "/runs/claude-token";
/** The task's setting that says whose plan it uses: "shared", or "person:<GitHub id>:<login>". */
export const CLAUDE_PLAN_ENV = "AUTOPILOT_CLAUDE_PLAN";
/** The one key of a person's secret: the same name the worker secret keeps the shared token under. */
export const PERSON_TOKEN_KEY = "CLAUDE_CODE_OAUTH_TOKEN";

const LOGIN = /^[\w.@-]{1,100}$/;
const PERSON_ID = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A plan as handed in or kept, checked. Null when it is not one. */
export function readClaudePlan(value: unknown): ClaudePlan | null {
  if (!isRecord(value)) return null;
  if (value.whose === "shared") return { whose: "shared" };
  if (value.whose !== "person" || !PERSON_ID(value.person)) return null;
  const login = typeof value.login === "string" && LOGIN.test(value.login) ? value.login : null;
  return { whose: "person", person: value.person, login };
}

/** The plan as the task's setting says it. */
export function claudePlanSetting(plan: ClaudePlan): string {
  return plan.whose === "shared" ? "shared" : `person:${plan.person}:${plan.login ?? ""}`;
}

/** The task's setting read back. Null when it is not set, or not one: the worker then says nothing of it. */
export function claudePlanOfSetting(value: string | undefined): ClaudePlan | null {
  if (value === "shared") return { whose: "shared" };
  const match = /^person:(\d{1,15}):([\w.@-]{0,100})$/.exec(value ?? "");
  if (!match) return null;
  const person = Number(match[1]);
  if (!PERSON_ID(person)) return null;
  return { whose: "person", person, login: match[2] === "" ? null : match[2]! };
}

/**
 * The secret a person's token is kept in, under the people's prefix: one per person, by GitHub's
 * number for their account (it stays when the account is renamed). The prefix ends with "/".
 */
export function personSecretName(prefix: string, person: number): string {
  return `${prefix}${person}`;
}

/** A person's own Claude token as Settings, Your account shows it: never the value. */
export interface OwnClaudeToken {
  /** "set": saved here. "not-set": none, and the run of this person uses what the next line says. */
  state: "set" | "not-set";
  /** The last four characters, when set. */
  last4: string | null;
  /** ISO 8601: when it was last saved. */
  changedAt: string | null;
  /** The kind of sign-in: seen in use by a run when there was one, else from its shape at the save. */
  kind: SignInKind | null;
  /** Whether a worker proved it: "unproven" until a test or a run says. */
  proof: "unproven" | "proven" | "failed" | null;
  /** The last test in a worker, when there was one. */
  test: OwnTokenTest | null;
  /**
   * What this person's runs use while they have none: "shared" when the token in Settings,
   * Connectors is theirs (they saved it, or it was set at install by one of them), "waits" when
   * their runs wait for their own.
   */
  without: "shared" | "waits";
  /**
   * Whether it can be saved from here: "yes", "no-permission" (the install's AWS role may not keep
   * personal tokens yet: an admin applies the infrastructure change), or "no-bucket".
   */
  canSave: "yes" | "no-permission" | "no-bucket";
}

/** A test of a person's own token in a worker: as Settings, Connectors' test. */
export interface OwnTokenTest {
  state: "running" | "passed" | "failed" | "lost";
  /** ISO 8601: when it started, or when it reported. */
  at: string;
  /** The service's own reason, cleaned of anything secret. Null while it runs. */
  detail: string | null;
}

/**
 * Home's welcome for a person whose runs wait for their own Claude token: everyone but those the
 * shared token is theirs, where the install can keep personal tokens (Team, step 3). Left out of
 * Home for anyone else.
 *
 * - "card": no token yet. The card with why and the steps, the token's field, and Dismiss.
 * - "saved": saved in the last day, and not dismissed. One line that it is set, with Test and
 *   Dismiss; the page shows it only on the day it was saved.
 * - "line": no token yet, and the card was dismissed. One quiet line, since nothing of theirs can
 *   run without it.
 */
export interface TokenWelcome {
  show: "card" | "saved" | "line";
  /** Their own token as Settings, Your account shows it: never the value. */
  token: OwnClaudeToken;
}

/** POST: the signed-in person dismisses Home's welcome for their Claude token. For themselves only. */
export const TOKEN_WELCOME_DISMISS_PATH = "/api/settings/account/claude-token/dismiss";

/** POST /api/settings/account/claude-token: the token, alone. */
export interface SaveOwnTokenRequest {
  value: string;
}

/** What a save, a removal or a test of a person's own token answers: what happened, in a sentence. */
export interface OwnTokenSaid {
  said: string;
}

/** The refusal when the install's AWS role may not keep personal tokens yet. */
export const OWN_TOKEN_NOT_ALLOWED = "the install cannot keep personal tokens yet";

/**
 * The refusal when another save or removal of the person's own token (or of their GitHub
 * permission) is under way, and did not end within a short wait: the same as Settings, Connectors'.
 */
export const OWN_TOKEN_BUSY = "another change is being saved";

/** A refusal of a save, a removal or a test of a person's own token, as the page says it. */
export const OWN_TOKEN_REFUSED: Readonly<Record<string, string>> = {
  [OWN_TOKEN_BUSY]: "Another change is being saved. Try again in a moment.",
  "not the right shape": "That is not a Claude token: it starts with sk-ant-. Make one with claude setup-token in your own terminal.",
  [OWN_TOKEN_NOT_ALLOWED]:
    "This install cannot keep personal tokens yet: its AWS permissions lack it. An admin applies the change in the install guide. Nothing was changed, and the shared token keeps working.",
  "Autopilot has no bucket to keep the setting in yet": "This cannot be saved yet: Autopilot has no bucket to keep it in.",
  "AWS is still deleting your previous token":
    "AWS is still deleting the token you removed, so the new one could not be kept yet. Nothing was changed. Save it again in a minute.",
  "no token to test": "There is no token to test. Save one first.",
  "a test is running already": "A test is running already. Wait for it to report.",
  "every agent slot is in use": "Every agent slot is in use. Test again when a run ends.",
  "the control function does not know its own address": "Autopilot does not know its own address yet, so no worker can report. Try again in a minute.",
};

/** The token of a person's secret: one JSON object with the token under its one key. Null otherwise. */
export function tokenInSecret(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const token = isRecord(value) ? value[PERSON_TOKEN_KEY] : undefined;
  return typeof token === "string" && token.trim() !== "" ? token.trim() : null;
}

/** Why the control function gave a run no token of its person's: the refusals the worker reads. */
export const OWN_TOKEN_UNREADABLE = {
  /** The install's role may not read the people's secrets yet. */
  notAllowed: "the install cannot read personal tokens yet",
  /** Nothing is kept for the person any more. */
  gone: "no Claude token is kept for this person",
  /** What is kept is not a token as Autopilot keeps it. */
  malformed: "the kept Claude token is not one",
  /** The run's token names no person: it uses the shared token. */
  shared: "this run uses the shared token",
} as const;
