/**
 * Made-up answers, for working on the app without a server.
 * The client uses this file only when VITE_SAMPLE_DATA=1, and a build without that flag
 * leaves it out. Every ticket, person and address here is invented.
 *
 * Each area's answers are in its own file; this one answers signing in and the frame, and
 * hands every other call to the area whose route fits it. `?sample=` in the address picks a
 * case: `empty`, `error`, `slow` or `paused`; Security has `old` too, a server from before it;
 * Settings, Models has `model-running` and `model-failed` (models.ts); first-run
 * setup's are in setup.ts. Who
 * signs in, and the team's cases (`member`, `pick`, `refused` and more), are in team.ts.
 */
import type { ShellData } from "../api/types";
import { matchRoute } from "../lib/router";
import { DEVELOPMENT_SAMPLES } from "./development";
import { HOME_SAMPLES, holdSampleNow, sampleNeedsYou } from "./home";
import { INSIGHTS_SAMPLES } from "./insights";
import { MODELS_SAMPLES, sampleModelsFrame } from "./models";
import { OPS_SAMPLES } from "./ops";
import { PLAN_LIMIT_SAMPLES } from "./plan-limit";
import { QUEUE_SAMPLES } from "./queue";
import { QUEUE_AUTO_SAMPLES } from "./queue-auto";
import { RUNNER_CHECK_SAMPLES } from "./runner-check";
import { sampleCut, sampleOwnHome, sampleRefusal } from "./mine";
import type { SampleAnswer, SampleRoute } from "./registry";
import { RUN_LOG_SAMPLES } from "./run-log";
import { REPOSITORIES_SAMPLES, sampleShellRepos } from "./repositories";
import { REVIEWS_SAMPLES, withSampleReviews } from "./reviews";
import { REVIEWING_SAMPLES } from "./reviewing";
import { RUNS_SAMPLES } from "./runs";
import { SECURITY_SAMPLES, sampleUrgentFindings } from "./security";
import { SETTINGS_SAMPLES, sampleRunAuto, sampleRunLimit } from "./settings";
import { SETUP_SAMPLES, noteSetupSignIn } from "./setup";
import { SKILL_IMPORT_SAMPLES } from "./skill-import";
import { SKILL_LINE_SAMPLES } from "./skill-line";
import { SKILLS_SETTINGS_SAMPLES } from "./skills-settings";
import { TEAM_SAMPLES, sampleActsAsKept, sampleRole, sampleSession } from "./team";
import { TICKETS_SAMPLES } from "./tickets";
import { USAGE_SAMPLES } from "./usage";

/** Stands in for a session token. It has the shape of one and opens nothing. */
const SAMPLE_TOKEN = "sample-data-not-a-real-token";

/** Whether the sample is paused: the `paused` case starts so, and the Pause button turns it. */
let paused: boolean | null = null;

function shell(scenario: string | null): ShellData {
  // Security's count is its critical and high findings that need you. A server from before Security sends none.
  const urgent = sampleUrgentFindings(scenario);
  return {
    generatedAt: new Date().toISOString(),
    paused: paused ?? scenario === "paused",
    // What needs the person: from their own tickets, whatever a page shows (mine.ts).
    needsYou: sampleNeedsYou(scenario, (home) => sampleOwnHome(home, scenario)),
    slots: { used: scenario === "empty" ? 0 : 1, total: sampleRunLimit() },
    counts: urgent === undefined ? {} : { security: urgent },
    attention: [],
    repos: sampleShellRepos(scenario),
    role: sampleRole(scenario),
    models: sampleModelsFrame(scenario),
    runAuto: sampleRunAuto(scenario),
  };
}

const FRAME_SAMPLES: readonly SampleRoute[] = [
  // Who the case signs in as, or why they may not (sample/team.ts).
  { method: "GET", path: "/api/session", answer: ({ scenario }) => sampleSession(scenario) },
  {
    method: "POST",
    path: "/auth/session",
    answer({ scenario, body }) {
      noteSetupSignIn(scenario, body);
      const session = sampleSession(scenario);
      if (session.status === 200) sampleActsAsKept(scenario, true);
      return session.status === 200 ? { status: 200, body: { token: SAMPLE_TOKEN, session: session.body } } : session;
    },
  },
  {
    method: "POST",
    path: "/auth/sign-out",
    answer: ({ scenario }) => {
      sampleActsAsKept(scenario, false);
      return { status: 204, body: null };
    },
  },
  { method: "GET", path: "/api/shell", answer: ({ scenario }) => ({ status: 200, body: shell(scenario) }) },
  {
    method: "POST",
    path: "/api/pause",
    answer({ body }) {
      const wanted = typeof body === "object" && body !== null ? (body as { paused?: unknown }).paused : null;
      if (typeof wanted !== "boolean") return { status: 400, body: { error: "say paused: true or false" } };
      paused = wanted;
      return { status: 200, body: { paused } };
    },
  },
];

// The first route that fits an address answers it. An area that answers for its own tickets by
// their keys (the reviews' two runs) comes before the areas that answer for any ticket and hand
// the ones they do not know straight to RUNS_SAMPLES (the skill line's).
const ALL: readonly SampleRoute[] = [
  ...FRAME_SAMPLES,
  ...SETUP_SAMPLES,
  ...REPOSITORIES_SAMPLES,
  ...REVIEWING_SAMPLES,
  ...REVIEWS_SAMPLES,
  // The Queue's: before the skill line's, as a Send with Start after keeps its waits first.
  // Let Autopilot decide's come first: they hand the Queue's own whatever is not theirs.
  ...QUEUE_AUTO_SAMPLES,
  ...QUEUE_SAMPLES,
  ...SKILL_LINE_SAMPLES,
  ...HOME_SAMPLES,
  ...withSampleReviews(DEVELOPMENT_SAMPLES),
  ...RUNS_SAMPLES,
  ...TICKETS_SAMPLES,
  ...SETTINGS_SAMPLES,
  ...MODELS_SAMPLES,
  ...SKILLS_SETTINGS_SAMPLES,
  ...TEAM_SAMPLES,
  ...SKILL_IMPORT_SAMPLES,
  ...OPS_SAMPLES,
  ...PLAN_LIMIT_SAMPLES,
  ...RUNNER_CHECK_SAMPLES,
  ...USAGE_SAMPLES,
  ...RUN_LOG_SAMPLES,
  ...SECURITY_SAMPLES,
  ...INSIGHTS_SAMPLES,
];

/** The routes only an admin may call, as the server marks them: the organization's settings, Pause, and settling a finding. */
function adminOnly(method: string, path: string): boolean {
  if (path === "/api/settings/account" || path.startsWith("/api/settings/account/")) return false;
  // The skills library, and each repository's own skills, are read by everyone; only an admin changes them (Team, step 4).
  if (method === "GET" && (path === "/api/settings/skills" || path.startsWith("/api/settings/skills/repos/"))) return false;
  if (method === "GET" && path === "/api/people") return true;
  if (path.startsWith("/api/settings/") || path === "/api/security/settings") return true;
  if (method !== "POST") return false;
  return path === "/api/pause" || /^\/api\/security\/findings\/[^/]+\/state$/.test(path);
}

/** Stands in for the server: the same paths, the same shapes. */
export async function answer(method: string, address: string, body?: unknown): Promise<SampleAnswer> {
  holdSampleNow(Date.now());
  const scenario = new URLSearchParams(window.location.search).get("sample");
  const [path = "", search = ""] = address.split("?", 2);
  // A member on an admin's route, as the server refuses one.
  if (sampleRole(scenario) === "member" && adminOnly(method, path)) return { status: 403, body: { error: "admins only" } };
  // Another person's ticket, for a member: refused before anything is done (mine.ts).
  const refused = sampleRefusal(method, path, body, scenario);
  if (refused !== null) return refused;
  const query = new URLSearchParams(search);
  for (const route of ALL) {
    if (route.method !== method) continue;
    const params = matchRoute(route.path, path);
    if (params) return sampleCut(method, path, query, body, scenario, await route.answer({ params, query, body, scenario }));
  }
  return { status: 404, body: null };
}
