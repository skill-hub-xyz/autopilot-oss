/**
 * Autopilot acting as a person on GitHub (docs/how-it-works.md, "Acting as each person on GitHub").
 *
 * Sign-in asks GitHub for an expiring permission that comes with a refresh token, and Autopilot
 * keeps the pair for a person it lets in, in their own secret under the people's prefix, so that
 * what a person does from inside Autopilot (a review, a merge, a pull request) is theirs on GitHub.
 * The control function alone reads it; no answer, note, record or worker ever holds it. Settings,
 * Your account shows only what is below. Browser-safe.
 */

/**
 * Settings, Your account: "Autopilot acts as you on GitHub", for the signed-in person only.
 *
 * - "connected": the permission is kept, since `since`, for the GitHub account `login`.
 * - "not-connected": none is kept (never signed in since this came, signed out, Disconnect, gone
 *   30 days without a sign-in, or it could not be kept at sign-in).
 * - "sign-in-again": GitHub stopped taking it (taken back on GitHub, or run out), and it was dropped.
 */
export interface PersonGitHub {
  state: "connected" | "not-connected" | "sign-in-again";
  /** The GitHub account it acts as. Null when not connected. */
  login: string | null;
  /** ISO 8601: connected since, or when GitHub stopped taking it. Null when not connected. */
  since: string | null;
  /** The last check that it works: GitHub asked "who am I" with it. Null: never checked. */
  check: { at: string; ok: boolean } | null;
  /**
   * Whether this install can keep it: "yes"; "no-permission" (the install's AWS role may not keep
   * people's secrets yet); "no-place" (no bucket, or no place for people's secrets).
   */
  canKeep: "yes" | "no-permission" | "no-place";
}

/** POST: the signed-in person stops Autopilot acting as them. For themselves only. */
export const GITHUB_DISCONNECT_PATH = "/api/settings/account/github/disconnect";

/** What Disconnect answers: what happened, in a sentence. */
export interface GitHubDisconnected {
  said: string;
}

/** Disconnect's sentence, as the server says it and the sample repeats it. */
export const GITHUB_DISCONNECTED_SAID = "Disconnected. Autopilot no longer acts as you on GitHub. Sign in again to connect it.";

/** The refusals of Disconnect, and the words the page shows for each. */
export const GITHUB_DISCONNECT_REFUSED: Readonly<Record<string, string>> = {
  "nowhere to keep it": "This install keeps no GitHub permission, so there is nothing to disconnect.",
  "the install cannot keep personal tokens yet":
    "This install cannot change people's secrets yet: its AWS permissions lack it. An admin applies the change in the install guide.",
  "another change is under way": "Another change to it is under way. Try again in a moment.",
};

/**
 * Why Autopilot cannot act as a person on a repository, the same for every caller:
 * - "not_connected": no permission of theirs is kept;
 * - "sign_in_again": GitHub stopped taking it, or no longer answers to it;
 * - "no_access": they may not do this there (not admitted now, a repository Autopilot does not
 *   work on, or GitHub refused them).
 */
export type ActAsWhy = "not_connected" | "sign_in_again" | "no_access";

/** How a screen says each, in one line. */
export const ACT_AS_WORDS: Readonly<Record<ActAsWhy, string>> = {
  not_connected: "Sign in again to do this: Autopilot does not hold your GitHub permission.",
  sign_in_again: "Sign in again to do this: GitHub no longer takes the permission Autopilot held.",
  no_access: "GitHub does not let you do this here.",
};

/**
 * Merge and Update branch go out in the name of whoever presses. When Autopilot cannot act as
 * them, one way of saying it for each: the first two are the same to the person, who signs in
 * again either way.
 */
export const MERGE_AS_WORDS: Readonly<Record<ActAsWhy, string>> = {
  not_connected: "Sign in again to merge.",
  sign_in_again: "Sign in again to merge.",
  no_access: "GitHub does not let you merge here.",
};

export const UPDATE_AS_WORDS: Readonly<Record<ActAsWhy, string>> = {
  not_connected: "Sign in again to update the branch.",
  sign_in_again: "Sign in again to update the branch.",
  no_access: "GitHub does not let you update this branch.",
};

/**
 * Whose name one of Autopilot's pull requests carries on GitHub: the person whose run opened it
 * (by their login), or Autopilot's own account, when no one's permission was on hand then. A pull
 * request in Autopilot's name does not stop its sender approving it on GitHub.
 */
export type OpenedAs = { as: "person"; login: string } | { as: "app" };
