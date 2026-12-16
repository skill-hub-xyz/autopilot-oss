/**
 * First-run setup's made-up answers. Setup is open only in the cases named `setup…`; in every
 * other case the install is set up, as an install that has run for a while is.
 *
 *   ?sample=setup          a new install: the code, then every step to do
 *   ?sample=setup-linear   the App made and its admin signed in: Linear is next
 *   ?sample=setup-personal as setup-linear, with the App made under a person's own account
 *   ?sample=setup-done     all of it done but Finish
 *
 * The code is 7K4M-9QWX-2RTB. The App, its owner and its repositories are invented.
 */
import { setupCodeOf, type SetupApp, type SetupProgress } from "@autopilot/core/screens";
import { sampleFieldSet } from "./connectors";
import type { SampleAnswer, SampleRoute } from "./registry";

const CODE = "7K4M9QWX2RTB";
/** Who signs in in the sample (team.ts). */
const ADMIN = "sample-approver";

/** The App, under the organization named, or under the person's own account when none is. */
function app(org: string | null): SetupApp {
  return {
    name: "Autopilot k3x9q2",
    owner: org ?? ADMIN,
    organization: org !== null,
    installUrl: "https://example.com/github/apps/autopilot-k3x9q2/installations/new",
    permissionsUrl:
      org === null
        ? "https://example.com/github/settings/apps/autopilot-k3x9q2/permissions"
        : `https://example.com/github/organizations/${encodeURIComponent(org)}/settings/apps/autopilot-k3x9q2/permissions`,
    repositories: 3,
  };
}

const isSetup = (scenario: string | null) => scenario?.startsWith("setup") === true;

/**
 * What each case has done so far; a step taken on the page moves it on. `org`: the organization
 * the App is made under, null for the person's own account.
 */
let kept: { scenario: string | null; made: boolean; org: string | null; admin: boolean; address: string | null; done: boolean } | null = null;
function state(scenario: string | null) {
  if (!kept || kept.scenario !== scenario) {
    const later = scenario === "setup-linear" || scenario === "setup-personal" || scenario === "setup-done";
    const org = scenario === "setup-personal" ? null : "example-org";
    kept = { scenario, made: later, org, admin: later, address: later ? window.location.origin : null, done: false };
  }
  return kept;
}

function progress(scenario: string | null): SetupProgress {
  const now = state(scenario);
  return {
    address: now.address,
    github: now.made ? app(now.org) : null,
    admin: now.admin ? ADMIN : null,
    linear: sampleFieldSet(scenario, "linear-api-key") && sampleFieldSet(scenario, "linear-team"),
    claude: sampleFieldSet(scenario, "claude-token"),
    codex: sampleFieldSet(scenario, "codex-key"),
    done: now.done,
  };
}

/** The code's check, as the server makes it. */
function refusal(scenario: string | null, body: unknown): SampleAnswer | null {
  if (!isSetup(scenario) || state(scenario).done) return { status: 409, body: { error: "setup is done" } };
  const typed = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : null;
  if (typeof typed !== "string" || setupCodeOf(typed) !== CODE) return { status: 403, body: { error: "wrong code" } };
  return null;
}

/**
 * POST /auth/session in a setup case: the one who signs in with the code is its first admin
 * (server.ts calls this before it answers).
 */
export function noteSetupSignIn(scenario: string | null, body: unknown): void {
  const typed = typeof body === "object" && body !== null ? (body as { setup?: unknown }).setup : null;
  if (isSetup(scenario) && state(scenario).made && typeof typed === "string" && setupCodeOf(typed) === CODE) {
    state(scenario).admin = true;
  }
}

export const SETUP_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/setup",
    answer: ({ scenario }) => ({ status: 200, body: { setup: isSetup(scenario) && !state(scenario).done ? "open" : "closed" } }),
  },
  {
    method: "POST",
    path: "/api/setup/state",
    answer: ({ scenario, body }) => refusal(scenario, body) ?? { status: 200, body: progress(scenario) },
  },
  {
    method: "POST",
    path: "/api/setup/github/start",
    answer({ scenario, body }) {
      const refused = refusal(scenario, body);
      if (refused) return refused;
      if (state(scenario).made) return { status: 409, body: { error: "the app is made" } };
      const { address, org } = body as { address?: unknown; org?: unknown };
      state(scenario).address = typeof address === "string" ? address : null;
      state(scenario).org = typeof org === "string" && org.trim() !== "" ? org.trim() : null;
      // The page goes straight back with sample data; this is where the App would be made.
      return { status: 200, body: { action: "https://example.com/github/settings/apps/new?state=sample-state", manifest: "{}" } };
    },
  },
  {
    method: "POST",
    path: "/api/setup/github/finish",
    answer({ scenario, body }) {
      const refused = refusal(scenario, body);
      if (refused) return refused;
      state(scenario).made = true;
      return { status: 200, body: progress(scenario) };
    },
  },
  {
    method: "POST",
    path: "/api/setup/finish",
    answer({ scenario, body }) {
      const refused = refusal(scenario, body);
      if (refused) return refused;
      const now = progress(scenario);
      if (!now.github || !now.admin || !now.linear || !now.claude) return { status: 409, body: { error: "not finished" } };
      state(scenario).done = true;
      return { status: 200, body: { ...now, done: true } };
    },
  },
];
