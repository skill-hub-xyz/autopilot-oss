/**
 * Made-up answers for Autopilot's own skills reaching a run (docs/design/README.md, "Skills: the
 * library, roles and reviews"). The library and each repository's settings are Settings → Skills'
 * sample (skills-settings.ts), so the picker, the run page and Settings agree, and a save there
 * is seen here:
 * - every repository's skill list in two groups: the library's skills switched on for it, and the
 *   repository's own (the web repository has none of its own);
 * - ENG-942, never sent: its Send sheet offers both groups, and Start run is checked as the
 *   server checks it (the judge is never the author). `?sample=refused` stands the backend's code
 *   reviewer in as a Claude model, which Settings cannot save yet, so the refusal can be seen;
 * - ENG-940: a run that used Autopilot's ap-feature, said under the run page's title;
 * - ENG-941: a run whose pick, ui-review, was not on the commit it worked from: said first.
 * - ENG-943: a backend run given the imported safe-migrations, which Claude Code used: the line
 *   names it with its source and commit (skill-import.ts). Nobody picked: the backend's default
 *   import is its fallback.
 * - ENG-944: a backend run whose Claude Code signed in the old way: the imported skill was left out, and the line says why.
 * - ENG-945: a backend run with safe-migrations picked on the Send sheet: it loads it first.
 * - ENG-946: a backend run with safe-migrations picked, whose copy did not match: the missed pick
 *   is said once, with why, and the run went as if nothing was picked.
 * - ENG-948: a backend run that started after its default import, safe-migrations, was removed
 *   from the library: the line says it was left out and why, and Claude picked among the
 *   repository's own skills.
 * ENG-942's sheet offers the backend's imported group too, and its line for "Autopilot decides"
 * names the default import.
 * Settings → Skills' Repository part reads the same skills, with their files and what else each
 * branch has at its root: the backend has CLAUDE.md, AGENTS.md and three commands, mobile no
 * rules file, the web repository CLAUDE.md alone. `?sample=github-down`: the repositories cannot
 * be read, so the backend and mobile show what was read 14 minutes ago, and the web repository,
 * never read, shows nothing.
 * Anything else goes on to the other areas' answers.
 */
import {
  bindingName,
  currentClaudeModel,
  bindingsRefusal,
  chooseSkill,
  skillLineText,
  type RunEvent,
  type RunEventsPage,
  type RunSummary,
  type ImportLeftOut,
  type RepoOwnRead,
  type SkillLine,
  type TicketRuns,
  type TicketView,
} from "@autopilot/core/screens";
import type { SampleAnswer, SampleCall, SampleRoute } from "./registry";
import { HOME_SAMPLES } from "./home";
import { RUNS_SAMPLES } from "./runs";
import { sampleAuthor } from "./models";
import { SAMPLE_LIBRARY, sampleSkillsOf } from "./skills-settings";
import { sampleImportLive, sampleImportOf, sampleImportSummary } from "./skill-import";
import { TICKETS_SAMPLES } from "./tickets";

const LINEAR = "https://example.com/linear";
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Each repository's own skills, as its default branch has them. The web repository has none. */
const OWN_SKILLS: Record<string, { name: string; description: string }[]> = {
  backend: [
    { name: "api-change", description: "Change an endpoint: handler, validation, store and tests together." },
    { name: "migration", description: "Add a database migration that can run on a live table." },
  ],
  mobile: [{ name: "ui-review", description: "Check a screen against the design before it is called done." }],
  web: [],
};

/** What else each repository's default branch has at its root, for Settings → Skills. */
const OWN_FILES: Record<string, { claudeMd: boolean; agentsMd: boolean; commands: number }> = {
  backend: { claudeMd: true, agentsMd: true, commands: 3 },
  mobile: { claudeMd: false, agentsMd: false, commands: 0 },
  web: { claudeMd: true, agentsMd: false, commands: 0 },
};

/** A repository's own skills and rules files, read from its default branch `at` (Settings → Skills). */
function ownRead(repo: string, at: number): RepoOwnRead | null {
  const skills = OWN_SKILLS[repo];
  const files = OWN_FILES[repo];
  if (skills === undefined || files === undefined) return null;
  const blob = `https://example.com/github/example-org/${repo}/blob/main`;
  return {
    at: iso(at),
    branch: "main",
    skills: skills.map((skill) => {
      const path = `.claude/skills/${skill.name}/SKILL.md`;
      return { ...skill, path, url: `${blob}/${path}` };
    }),
    claudeMd: files.claudeMd ? `${blob}/CLAUDE.md` : null,
    agentsMd: files.agentsMd ? `${blob}/AGENTS.md` : null,
    commands: files.commands,
  };
}

const NEW_TICKET = "ENG-942";
const LIBRARY_RUN = { ticket: "ENG-940", runId: "a1b2c3d4e940" };
const MISSED_RUN = { ticket: "ENG-941", runId: "a1b2c3d4e941" };
const IMPORTED_RUN = { ticket: "ENG-943", runId: "a1b2c3d4e943" };
const LEFT_OUT_RUN = { ticket: "ENG-944", runId: "a1b2c3d4e944" };
const PICKED_IMPORT_RUN = { ticket: "ENG-945", runId: "a1b2c3d4e945" };
const PICK_LEFT_OUT_RUN = { ticket: "ENG-946", runId: "a1b2c3d4e946" };
const REMOVED_DEFAULT_RUN = { ticket: "ENG-948", runId: "a1b2c3d4e948" };

const TICKETS: Record<string, Omit<TicketView, "generatedAt">> = {
  [NEW_TICKET]: {
    key: NEW_TICKET,
    title: "[BE] Return 404, not 500, for a deleted project",
    description: "GET /projects/:id answers 500 for a project that was deleted. It should answer 404.\n\nDone when:\n- [ ] A deleted id answers 404\n- [ ] A test covers it",
    url: `${LINEAR}/${NEW_TICKET}`,
    repo: "backend",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
  },
};

/**
 * Each run's line, as the worker would say it from its repository's settings, chosen the way the
 * worker chooses (chooseSkill): web has the defaults (ap-feature, Opus 5.6 at max); mobile has
 * ap-feature off and ap-bug as its default, written by Sonnet 5.6 at high effort, and its pick,
 * ui-review, was not on the commit; the backend has safe-migrations on and as its default import.
 */
function lineOf(runId: string): SkillLine | null {
  const run = Object.values(RUNS).find((one) => one.runId === runId);
  const settings = run ? sampleSkillsOf(run.repo) : null;
  if (!run || !settings) return null;
  const roles = {
    author: bindingName(settings.bindings.author),
    planReviewer: bindingName(settings.bindings.planReviewer),
    codeReviewer: bindingName(settings.bindings.codeReviewer),
  };
  const given = run.imported ? sampleImportOf(run.imported) : null;
  const staged = {
    given: given !== null && !run.leftOut ? [given.name] : [],
    leftOut: given !== null && run.leftOut ? [{ name: given.name, why: run.leftOut }] : [],
  };
  const use = chooseSkill(
    { ...settings, picked: run.picked ?? null },
    (run.ownAtCommit ?? OWN_SKILLS[run.repo] ?? []).map((skill) => skill.name),
    SAMPLE_LIBRARY.map((skill) => skill.name),
    staged,
  );
  // A picked import left out is said once, as the missed pick.
  const leftOut = staged.leftOut.filter((one) => one.name !== use.missed?.skill);
  return {
    skill: use.skill,
    owner: use.owner,
    why: use.why,
    fallback: use.fallback,
    ...(use.fallbackImported ? { fallbackImported: true as const } : {}),
    rubric: use.rubric,
    missed: use.missed ?? null,
    ...roles,
    ...(given !== null && !run.leftOut ? { imported: [given] } : {}),
    ...(leftOut.length > 0 ? { importsLeftOut: leftOut } : {}),
  };
}

interface SampleRun {
  runId: string;
  title: string;
  repo: "web" | "mobile" | "backend";
  pull: number;
  /** The skill picked on the Send sheet. */
  picked?: string;
  /** The repository's own skills at the commit the run worked from, when they differ from its default branch's. */
  ownAtCommit?: { name: string }[];
  /** An imported skill the run's input named. */
  imported?: string;
  /** Left out, and why; else given, and used. */
  leftOut?: ImportLeftOut;
}

const RUNS: Record<string, SampleRun> = {
  [IMPORTED_RUN.ticket]: { runId: IMPORTED_RUN.runId, title: "Add a nullable archived_at column to projects", repo: "backend", pull: 212, imported: "safe-migrations" },
  [LEFT_OUT_RUN.ticket]: {
    runId: LEFT_OUT_RUN.runId,
    title: "Index the tasks table by project and status",
    repo: "backend",
    pull: 214,
    imported: "safe-migrations",
    leftOut: "relay",
  },
  [PICKED_IMPORT_RUN.ticket]: {
    runId: PICKED_IMPORT_RUN.runId,
    title: "Add an index to the events table without locking it",
    repo: "backend",
    pull: 216,
    picked: "safe-migrations",
    imported: "safe-migrations",
  },
  [PICK_LEFT_OUT_RUN.ticket]: {
    runId: PICK_LEFT_OUT_RUN.runId,
    title: "Drop the unused legacy tokens table",
    repo: "backend",
    pull: 218,
    picked: "safe-migrations",
    imported: "safe-migrations",
    leftOut: "copy",
  },
  [REMOVED_DEFAULT_RUN.ticket]: {
    runId: REMOVED_DEFAULT_RUN.runId,
    title: "Backfill the archived_at column in batches",
    repo: "backend",
    pull: 220,
    imported: "safe-migrations",
    leftOut: "removed",
  },
  [LIBRARY_RUN.ticket]: { runId: LIBRARY_RUN.runId, title: "Show the empty state on the projects page", repo: "web", pull: 41 },
  [MISSED_RUN.ticket]: {
    runId: MISSED_RUN.runId,
    title: "Keep the sign-out button above the keyboard",
    repo: "mobile",
    pull: 58,
    picked: "ui-review",
    ownAtCommit: [],
  },
};

function runOf(key: string, run: (typeof RUNS)[string], now: number): RunSummary {
  return {
    runId: run.runId,
    kind: "run",
    ticketKey: key,
    ticketTitle: run.title,
    ticketUrl: `${LINEAR}/${key}`,
    repo: run.repo,
    state: "done",
    phase: 5,
    doing: "",
    command: null,
    filesChanged: 2,
    startedAt: iso(now - 50 * MINUTE),
    endedAt: iso(now - 32 * MINUTE),
    pullUrl: `https://example.com/github/${run.repo}/pull/${run.pull}`,
    branch: `autopilot/${key.toLowerCase()}`,
    planning: false,
    stoppedBy: null,
    // The model that wrote: the repository's author binding, as nobody picked one.
    claude: authorOf(run.repo),
  };
}

function authorOf(repo: string): RunSummary["claude"] {
  const author = sampleSkillsOf(repo)?.bindings.author;
  return author ? ({ model: author.model, effort: author.effort } as RunSummary["claude"]) : null;
}

function eventsOf(runId: string, line: SkillLine, started: number): RunEvent[] {
  const used = line.imported?.[0]?.name;
  const given = line.owner === "imported" ? line.imported?.find((one) => one.name === line.skill) : undefined;
  // As the worker titles it (skillLineEvent).
  const title = line.missed
    ? line.missed.why === "gone"
      ? `The skill ${line.missed.skill} is not available`
      : `The imported skill ${line.missed.skill} was left out`
    : line.owner === "autopilot" && line.skill !== null
      ? `Claude Code uses Autopilot's skill ${line.skill}`
      : line.owner === "imported" && line.skill !== null
        ? `Claude Code uses the imported skill ${line.skill}`
        : "Claude Code picks the repository's skill that fits";
  const said = given
    ? {
        meta: `${given.source} at ${given.commit.slice(0, 7)}`,
        note: line.why === "picked" ? "Picked for this ticket on the Send sheet." : "This repository's default skill, when Autopilot decides.",
      }
    : { note: skillLineText(line) };
  const steps: Omit<RunEvent, "v" | "seq" | "ts" | "runId">[] = [
    { phase: 0, kind: "run", title: "Reading the ticket", doing: "Reading the ticket" },
    { phase: 0, kind: "run", title: "Cloned the repository", meta: "main at 4d5e6f7", doing: "Preparing the agent's copy" },
    { phase: 0, kind: "run", title, ...said, skillLine: line, doing: "Preparing the agent's copy" },
    { phase: 1, kind: "run", title: "Started Claude Code", doing: "Claude Code is working on the ticket" },
    ...(used ? [{ phase: 1, kind: "run" as const, title: `Using the ${used} skill`, skill: used, doing: "Claude Code is working on the ticket" }] : []),
    { phase: 3, kind: "edit", title: "Edited 2 files", doing: "Claude Code is working on the ticket" },
    { phase: 5, kind: "run", title: "Opened pull request", doing: "" },
    { phase: 5, kind: "end", title: "Opened a pull request", note: "The change is ready for review.", status: "done", doing: "" },
  ];
  return steps.map((step, index) => ({ v: 1, seq: index + 1, ts: iso(started + index * 2 * MINUTE), runId, ...step }) as RunEvent);
}

/** The next area's answer for the same address: these samples add to the others, never replace them. */
function onward(routes: readonly SampleRoute[], method: SampleRoute["method"], path: string, call: SampleCall): SampleAnswer | Promise<SampleAnswer> {
  const next = routes.find((route) => route.method === method && route.path === path);
  return next ? next.answer(call) : { status: 404, body: null };
}

export const SKILL_LINE_SAMPLES: readonly SampleRoute[] = [
  {
    method: "POST",
    path: "/api/send",
    answer(call) {
      const asked = typeof call.body === "object" && call.body !== null ? (call.body as { ticket?: unknown; model?: unknown; effort?: unknown }) : {};
      const ticket = typeof asked.ticket === "string" ? TICKETS[asked.ticket] : undefined;
      if (ticket === undefined || ticket.repo === null) return onward(HOME_SAMPLES, "POST", "/api/send", call);
      const settings = sampleSkillsOf(ticket.repo);
      if (settings === null) return { status: 404, body: { error: "no such ticket" } };
      if (call.scenario === "refused") settings.bindings.codeReviewer = { model: "claude-sonnet-5-6", effort: "high" };
      // As the server takes a send: an earlier model is the one that took its place.
      const model = asked.model ?? settings.bindings.author.model;
      const author = { model: currentClaudeModel(model) ?? String(model), effort: String(asked.effort ?? settings.bindings.author.effort) };
      const refused = bindingsRefusal({ ...settings.bindings, author }, settings.sameKindAllowed);
      return refused === null ? { status: 200, body: { ok: true } } : { status: 400, body: { error: refused } };
    },
  },
  {
    method: "GET",
    path: "/api/repos/:repo/skills",
    answer({ params, scenario }) {
      const repo = params.repo ?? "";
      const own = OWN_SKILLS[repo];
      const settings = sampleSkillsOf(repo);
      if (own === undefined || settings === null) return { status: 404, body: { error: "no such repository" } };
      // On for the repository and live in the library, as the server offers them.
      const imported = (settings.imported ?? []).filter(sampleImportLive).flatMap((name) => {
        const one = sampleImportOf(name);
        const summary = sampleImportSummary(name);
        return one && summary !== null && !own.some((skill) => skill.name === name) ? [{ ...one, summary }] : [];
      });
      return {
        status: 200,
        body: {
          repo,
          skills: own,
          library: SAMPLE_LIBRARY.filter((skill) => !settings.off.includes(skill.name)).map(({ name, summary }) => ({ name, summary })),
          ...(imported.length > 0 ? { imported } : {}),
          defaultSkill: settings.defaultSkill,
          ...(settings.defaultImport !== undefined && imported.some((one) => one.name === settings.defaultImport) ? { defaultImport: settings.defaultImport } : {}),
          author: sampleAuthor(settings.bindings.author, scenario),
          generatedAt: new Date().toISOString(),
        },
      };
    },
  },
  {
    method: "GET",
    path: "/api/settings/skills/repos/:repo",
    answer({ params, scenario }) {
      const repo = params.repo ?? "";
      if (ownRead(repo, Date.now()) === null) return { status: 404, body: { error: "no such repository" } };
      if (scenario !== "github-down") return { status: 200, body: { repo, read: ownRead(repo, Date.now()) } };
      // The repositories cannot be read: the last read that worked, or none for one never read.
      const read = repo === "web" ? null : ownRead(repo, Date.now() - 14 * MINUTE);
      return { status: 200, body: { repo, read, failed: true } };
    },
  },
  {
    method: "GET",
    path: "/api/tickets/:key",
    answer(call) {
      const ticket = TICKETS[(call.params.key ?? "").toUpperCase()];
      if (ticket === undefined) return onward(TICKETS_SAMPLES, "GET", "/api/tickets/:key", call);
      return { status: 200, body: { ...ticket, generatedAt: new Date().toISOString() } };
    },
  },
  {
    method: "GET",
    path: "/api/tickets/:key/runs",
    answer(call) {
      const key = (call.params.key ?? "").toUpperCase();
      const now = Date.now();
      const generatedAt = iso(now);
      if (key === NEW_TICKET) {
        const body: TicketRuns = { ticket: { key, title: TICKETS[key]!.title, url: TICKETS[key]!.url }, current: null, earlier: [], generatedAt };
        return { status: 200, body };
      }
      const run = RUNS[key];
      if (run === undefined) return onward(RUNS_SAMPLES, "GET", "/api/tickets/:key/runs", call);
      const body: TicketRuns = { ticket: { key, title: run.title, url: `${LINEAR}/${key}` }, current: null, earlier: [runOf(key, run, now)], generatedAt };
      return { status: 200, body };
    },
  },
  {
    method: "GET",
    path: "/api/runs/:id/events",
    answer(call) {
      const runId = call.params.id ?? "";
      const line = lineOf(runId);
      if (line === null) return onward(RUNS_SAMPLES, "GET", "/api/runs/:id/events", call);
      const body: RunEventsPage = { runId, events: eventsOf(runId, line, Date.now() - 50 * MINUTE), next: null, done: true };
      return { status: 200, body };
    },
  },
];
