import { GITHUB_DISCONNECT_PATH, GITHUB_DISCONNECT_REFUSED, LINK_LINEAR_REFUSED, OWN_TOKEN_REFUSED, TOKEN_WELCOME_DISMISS_PATH } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost } from "../../api/client";
import type {
  AccountData,
  DroppedLink,
  GitHubDisconnected,
  EmailsAccess,
  LinearChoices,
  LinearLink,
  LinearPerson,
  LinkLinearRequest,
  LinkLinearResult,
  MembersAccess,
  OwnClaudeToken,
  OwnTokenSaid,
  PersonGitHub,
  TeamData,
  TokenWelcome,
  TeamPerson,
  Unlinked,
} from "../../api/types";

/** Settings, Team and a member's own account: the calls, and the outline each answer must have. */

export const TEAM_KEY = "/api/settings/team";
export const ACCOUNT_KEY = "/api/settings/account";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOrNull = (value: unknown) => typeof value === "string" || value === null;

const isLinearPerson = (value: unknown): value is LinearPerson =>
  isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && textOrNull(value.email) && textOrNull(value.avatarUrl);

const isLink = (value: unknown): value is LinearLink =>
  isRecord(value) &&
  isLinearPerson(value.account) &&
  ["email", "name", "login", "admin", "self"].includes(value.how as string) &&
  textOrNull(value.by) &&
  typeof value.at === "string" &&
  (value.confidence === undefined || value.confidence === "sure" || value.confidence === "likely") &&
  (value.basis === undefined || ["verified-email", "public-email", "commit-email", "name", "login"].includes(value.basis as string));

const isDropped = (value: unknown): value is DroppedLink =>
  isRecord(value) && isLinearPerson(value.account) && (value.was === "pick" || value.was === "match") && typeof value.at === "string";

const isUnlinked = (value: unknown): value is Unlinked =>
  isRecord(value) &&
  ["no-match", "two-fit", "taken", "admin", "unread"].includes(value.why as string) &&
  textOrNull(value.by) &&
  (value.dropped === null || isDropped(value.dropped));

const isPerson = (value: unknown): value is TeamPerson =>
  isRecord(value) &&
  typeof value.id === "number" &&
  typeof value.login === "string" &&
  textOrNull(value.name) &&
  textOrNull(value.avatarUrl) &&
  (value.role === "admin" || value.role === "member") &&
  typeof value.setAtInstall === "boolean" &&
  (value.linear === null || isLink(value.linear)) &&
  (value.unlinked === undefined || isUnlinked(value.unlinked)) &&
  textOrNull(value.lastSignedInAt);

const isChoices = (value: unknown): value is LinearChoices =>
  isRecord(value) && typeof value.team === "string" && (value.people === null || (Array.isArray(value.people) && value.people.every(isLinearPerson)));

const isMembers = (value: unknown): value is MembersAccess =>
  isRecord(value) &&
  (value.state === "granted" || ((value.state === "not-asked" || value.state === "not-approved") && typeof value.url === "string"));

const isEmails = (value: unknown): value is EmailsAccess =>
  isRecord(value) && (value.state === "granted" || (value.state === "not-asked" && textOrNull(value.url)));

const isTeam = (body: unknown): body is TeamData =>
  isRecord(body) &&
  typeof body.org === "string" &&
  typeof body.rolesUrl === "string" &&
  isMembers(body.members) &&
  Array.isArray(body.people) &&
  body.people.every(isPerson) &&
  textOrNull(body.readAt) &&
  isChoices(body.linear) &&
  (body.emails === undefined || isEmails(body.emails)) &&
  typeof body.generatedAt === "string";

const isOwnTest = (value: unknown) =>
  value === null ||
  (isRecord(value) &&
    (value.state === "running" || value.state === "passed" || value.state === "failed" || value.state === "lost") &&
    typeof value.at === "string" &&
    textOrNull(value.detail));

export const isOwnToken = (value: unknown): value is OwnClaudeToken =>
  isRecord(value) &&
  (value.state === "set" || value.state === "not-set") &&
  textOrNull(value.last4) &&
  textOrNull(value.changedAt) &&
  (value.kind === null || value.kind === "subscription" || value.kind === "api_key") &&
  (value.proof === null || value.proof === "unproven" || value.proof === "proven" || value.proof === "failed") &&
  isOwnTest(value.test) &&
  (value.without === "shared" || value.without === "waits") &&
  (value.canSave === "yes" || value.canSave === "no-permission" || value.canSave === "no-bucket");

/** Whether Autopilot acts as the person on GitHub, as Your account shows it: never the permission itself. */
export const isPersonGitHub = (value: unknown): value is PersonGitHub =>
  isRecord(value) &&
  (value.state === "connected" || value.state === "not-connected" || value.state === "sign-in-again") &&
  textOrNull(value.login) &&
  textOrNull(value.since) &&
  (value.check === null || (isRecord(value.check) && typeof value.check.at === "string" && typeof value.check.ok === "boolean")) &&
  (value.canKeep === "yes" || value.canKeep === "no-permission" || value.canKeep === "no-place");

const isAccount = (body: unknown): body is AccountData =>
  isRecord(body) &&
  isPerson(body.me) &&
  typeof body.org === "string" &&
  Array.isArray(body.admins) &&
  body.admins.every((one) => isRecord(one) && typeof one.login === "string" && textOrNull(one.name)) &&
  (body.claude === undefined || isOwnToken(body.claude)) &&
  (body.github === undefined || isPersonGitHub(body.github)) &&
  typeof body.generatedAt === "string";

const isLinked = (body: unknown): body is LinkLinearResult => isRecord(body) && body.ok === true && isPerson(body.person);

/** What a read comes to on a server from before the team: it is older than this screen. */
export interface NotThere {
  notThere: true;
}

export const isNotThere = (value: unknown): value is NotThere => isRecord(value) && value.notThere === true;

async function orNotThere<T>(read: Promise<T>): Promise<T | NotThere> {
  try {
    return await read;
  } catch (cause) {
    const missing = cause instanceof ApiError && (cause.status === 404 || cause.status === 501) && [null, "not found", "not built yet"].includes(cause.said);
    if (missing) return { notThere: true };
    throw cause;
  }
}

export const getTeam = (signal?: AbortSignal) => orNotThere(apiGet(TEAM_KEY, isTeam, signal));
export const getAccount = (signal?: AbortSignal) => orNotThere(apiGet(ACCOUNT_KEY, isAccount, signal));

/** An admin's: links a person's Linear account, sets them to Not linked, or gives them back to the matching. */
export const linkLinear = (id: number, request: LinkLinearRequest) =>
  apiPost(`/api/people/${id}/linear`, request, isLinked, LINK_LINEAR_REFUSED);

const isSaid = (body: unknown): body is OwnTokenSaid => isRecord(body) && typeof body.said === "string";
const isTestStarted = (body: unknown): body is { runId: string } => isRecord(body) && typeof body.runId === "string";

/** Saves the signed-in person's own Claude token. The value goes in this body alone, and never comes back. */
export const saveOwnToken = (value: string) => apiPost("/api/settings/account/claude-token", { value }, isSaid, OWN_TOKEN_REFUSED);

/** Takes the signed-in person's own Claude token out. */
export const removeOwnToken = () => apiPost("/api/settings/account/claude-token/remove", {}, isSaid, OWN_TOKEN_REFUSED);

/** One small worker task that reads their token as their runs do, and asks Claude for one word. */
export const testOwnToken = () => apiPost("/api/settings/account/claude-token/test", {}, isTestStarted, OWN_TOKEN_REFUSED);

const isDisconnected = (body: unknown): body is GitHubDisconnected => isRecord(body) && typeof body.said === "string";

/** Stops Autopilot acting as the signed-in person on GitHub: theirs alone. */
export const disconnectGitHub = () => apiPost(GITHUB_DISCONNECT_PATH, {}, isDisconnected, GITHUB_DISCONNECT_REFUSED);

/** Home's welcome for the person's own token (TokenWelcome), checked: Home shows none that is not one. */
export const isTokenWelcome = (value: unknown): value is TokenWelcome =>
  isRecord(value) && (value.show === "card" || value.show === "saved" || value.show === "line") && isOwnToken(value.token);

const isDismissed = (body: unknown): body is { ok: true } => isRecord(body) && body.ok === true;

/** Dismisses Home's welcome for the signed-in person's own token: theirs alone. */
export const dismissTokenWelcome = () => apiPost(TOKEN_WELCOME_DISMISS_PATH, {}, isDismissed, OWN_TOKEN_REFUSED);
