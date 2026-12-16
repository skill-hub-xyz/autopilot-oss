/**
 * First-run setup: the page a new install opens at /setup before anyone can sign in, and the
 * control function's routes behind it (apps/api/src/first-run.ts). The page asks for the one-time
 * setup code the function printed in its log, then takes the person through the GitHub App, Linear,
 * Claude and Codex, each ticked as it is done. Browser-safe: no server code here.
 *
 *   GET  /api/setup                  SetupAnswer: whether setup is open; asks for no code
 *   POST /api/setup/state            SetupCodeRequest, answers SetupProgress
 *   POST /api/setup/github/start     SetupAppStart, answers SetupAppForm
 *   POST /api/setup/github/finish    SetupAppFinish, answers SetupProgress
 *   POST /api/setup/finish           SetupCodeRequest and the first admin's session, answers SetupProgress
 *
 * Signing in during setup sends the code with the hand-off (POST /auth/session, `setup`): the one
 * who holds it becomes the first admin.
 */

/** Open: not set up yet, or part way. Closed: set up, here or by the install. Unknown: it cannot be read now. */
export type SetupOpen = "open" | "closed" | "unknown";

export interface SetupAnswer {
  setup: SetupOpen;
}

/** The GitHub App setup made, as the page shows it. */
export interface SetupApp {
  /** Its name on GitHub. */
  name: string;
  /** The account it was made under. */
  owner: string;
  /**
   * Whether that account is an organization. A person's App, private as setup makes it, can be
   * installed only on that person's own repositories. Left out: not known (an App setup made
   * before it kept this).
   */
  organization?: boolean;
  /** Where the App is installed on repositories, on GitHub. */
  installUrl: string;
  /**
   * The App's permissions page on GitHub. Email addresses, an account permission, cannot be asked
   * for in the manifest: it is added there by hand, if wanted.
   */
  permissionsUrl?: string;
  /** How many repositories it is installed on. Null: GitHub could not be asked just now. */
  repositories: number | null;
}

/** How far setup has come: each step's tick. */
export interface SetupProgress {
  /** The address saved with the GitHub App: what GitHub sends people back to. Null until then. */
  address: string | null;
  github: SetupApp | null;
  /** Who signed in as the first admin, by GitHub login. Null until someone has. */
  admin: string | null;
  /** Linear's key and team are set. */
  linear: boolean;
  /** Claude's token or API key is saved. */
  claude: boolean;
  /** The Codex key is saved. Optional. */
  codex: boolean;
  /** Setup is finished: the code is spent. */
  done: boolean;
}

export interface SetupCodeRequest {
  code: string;
}

export interface SetupAppStart {
  code: string;
  /** Where people open Autopilot, as the browser writes it: https://autopilot.example.com. */
  address: string;
  /** The GitHub organization to make the App in. Null: the person's own account. */
  org: string | null;
  /** The API's address, where the web app reaches it on another one. Null or left out: the same address. */
  api?: string | null;
}

/** The form the page posts to GitHub: GitHub makes the App from the manifest. */
export interface SetupAppForm {
  action: string;
  manifest: string;
}

export interface SetupAppFinish {
  code: string;
  /** The code GitHub sent the browser back with. */
  githubCode: string;
  /** The state setup sent GitHub, as it came back. */
  state: string;
}

/** The setup code's letters: no I, L, O or U, so no two look alike. */
export const SETUP_CODE_LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const SETUP_CODE_LENGTH = 12;

/**
 * The code as typed, as the server compares it: capitals, without spaces or dashes, and the
 * letters it never uses read as the digits they look like. Null: it cannot be a setup code.
 */
export function setupCodeOf(typed: string): string | null {
  const code = typed
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return code.length === SETUP_CODE_LENGTH && [...code].every((letter) => SETUP_CODE_LETTERS.includes(letter)) ? code : null;
}

/**
 * An address as a browser writes it: http or https, a host, a port perhaps, nothing after. Null
 * when it is not one. A path, a query, a fragment or a password is not part of an address.
 */
export function setupAddressOf(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length > 200) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  return url.origin === trimmed.toLowerCase() || url.origin === trimmed ? url.origin : null;
}

/** The code in groups of four, as the log prints it. */
export const setupCodeShown = (code: string): string => code.match(/.{1,4}/g)?.join("-") ?? code;

/** What the server's refusals of setup mean, in words for the person at the screen. */
export const SETUP_REFUSALS: Readonly<Record<string, string>> = {
  "wrong code": "That is not the setup code. Autopilot prints it in its log when it starts.",
  "setup is done": "Autopilot is set up already. Sign in instead.",
  "setup cannot be read": "Autopilot cannot read its setup right now. Try again in a moment.",
  "nowhere to keep it": "Autopilot has nowhere to keep its settings: its storage is not set up.",
  "not an address": "Give the address as the browser shows it: https:// or http://, then the name, and nothing after it.",
  "not an organization": "That is not an organization's name as GitHub writes it.",
  "the app is made": "The GitHub App is made already.",
  "not this setup": "GitHub's answer does not belong to this setup, or took over an hour. Create the App again.",
  "github no longer has it": "GitHub no longer has that App's details: they last an hour. Create the App again.",
  "sign in first": "Sign in with GitHub first.",
  "not the first admin": "Only the person who set up Autopilot can finish it.",
  "not finished": "Finish GitHub, Linear and Claude first.",
};
