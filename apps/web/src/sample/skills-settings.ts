/**
 * Made-up answers for Settings → Skills. Every repository and person here is invented.
 *
 * The sample's one library and one set of settings: the Send sheet's picker and the run page's
 * skill line read them from here too (skill-line.ts), so every page agrees.
 *
 * The library has a second skill here, `ap-bug`, so a skill switched off and another default can
 * be seen: Autopilot's own library has one skill so far, and `ap-bug` is sample data only. The
 * backend has the defaults; mobile has `ap-feature` off, `ap-bug` as its default, its own author
 * and an invariants file. A save is checked as the server checks it, and holds until the page is loaded again: a
 * path such as `../shared/rules.md` is refused under Save.
 *
 * `?sample=` in the address picks a case: `empty` (no bucket yet: read-only), `error` (nothing
 * can be read), `unreadable` (what is kept cannot be read: every repository has the defaults),
 * `stale` (someone else saved first: a save is refused, and Reload shows theirs) or `slow`.
 */
import {
  IMPORT_SAID,
  MAX_IMPORTED_ON,
  SKILLS_SAID,
  SKILLS_STALE,
  bindingsRefusal,
  defaultRepoSkillSettings,
  isInvariantsPath,
  currentBindings,
  readBindings,
  type LibrarySkill,
  type RepoSkillSettings,
  type SkillsSettingsData,
} from "@autopilot/core/screens";
import type { RepoKey } from "../api/types";
import type { SampleRoute } from "./registry";
import { sampleImportLive, sampleImportedRows, sampleImportsOnFrom } from "./skill-import";
import { sampleRole } from "./team";

const DAY = 24 * 60 * 60_000;
const SLOW_MS = 3000;
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const SAMPLE_LIBRARY: readonly LibrarySkill[] = [
  {
    name: "ap-feature",
    summary: "A feature or a fix: ask once, plan against the invariants, write alone, test with no new failures.",
    suits: ["feature", "bug", "chore"],
    roles: ["author", "planReviewer", "codeReviewer"],
  },
  {
    name: "ap-bug",
    summary: "A bug: reproduce it in a failing test first, fix the cause, and keep the test.",
    suits: ["bug"],
    roles: ["author", "planReviewer", "codeReviewer"],
  },
];

interface SampleRepo {
  repo: string;
  key: RepoKey;
  settings: RepoSkillSettings;
  savedBy: string | null;
  savedAt: string | null;
  revision: string;
}

const start = (): SampleRepo[] => {
  const defaults = defaultRepoSkillSettings();
  return [
    // The backend has the imported safe-migrations on, and as the skill "Autopilot decides" falls to (skill-import.ts).
    {
      repo: "example-org/backend",
      key: "backend",
      settings: { ...defaults, imported: ["safe-migrations"], defaultImport: "safe-migrations" },
      savedBy: "dev-lee",
      savedAt: new Date(Date.now() - 12 * DAY).toISOString(),
      revision: "backend-1",
    },
    {
      repo: "example-org/mobile",
      key: "mobile",
      settings: {
        ...defaultRepoSkillSettings(),
        off: ["ap-feature"],
        defaultSkill: "ap-bug",
        bindings: { ...defaults.bindings, author: { model: "claude-sonnet-5-6", effort: "high" }, codeReviewer: { model: "default", effort: "xhigh" } },
        invariants: "docs/invariants.md",
        // The one repository whose reviewers read the repository's files, not only the change.
        reviewersReadRepository: true,
      },
      savedBy: "dev-lee",
      savedAt: new Date(Date.now() - 2 * DAY).toISOString(),
      revision: "mobile-1",
    },
    { repo: "example-org/web", key: "web", settings: defaultRepoSkillSettings(), savedBy: null, savedAt: null, revision: "web-0" },
  ];
};

/** The repositories as saved in this page. */
let repos: SampleRepo[] | null = null;
const kept = () => (repos ??= start());

/** A repository's imported skills that are on and still in the library. */
const importedOn = (settings: RepoSkillSettings) => (settings.imported ?? []).filter(sampleImportLive);

const dataOf = (canSave: boolean): SkillsSettingsData => ({
  library: SAMPLE_LIBRARY.map((skill) => ({ ...skill, suits: [...skill.suits], roles: [...skill.roles] })),
  repos: kept().map((one) => ({ ...one, settings: structuredClone(one.settings) })),
  canSave,
  whyNot: canSave ? null : SKILLS_SAID.noBucket,
  imported: sampleImportedRows(kept().map((one) => ({ repo: one.repo, imported: importedOn(one.settings) }))),
});

// An imported skill's own page says where it is on, from the repositories here.
sampleImportsOnFrom((name) => kept().filter((one) => importedOn(one.settings).includes(name)).map((one) => one.repo));

/** A repository's settings as this page keeps them, by the web app's name for it: what its runs and its Send sheet go by. */
export function sampleSkillsOf(key: string): RepoSkillSettings | null {
  const one = kept().find((repo) => repo.key === key);
  return one ? structuredClone(one.settings) : null;
}

/** As the server checks a save (checkRepoSkillSettings), against this page's library. */
function refusalOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return SKILLS_SAID.unreadable;
  const settings = value as Partial<RepoSkillSettings>;
  const known = (name: unknown) => SAMPLE_LIBRARY.some((skill) => skill.name === name);
  if (!Array.isArray(settings.off) || !settings.off.every(known) || !known(settings.defaultSkill)) return SKILLS_SAID.unknownSkill;
  if (settings.off.includes(settings.defaultSkill!)) return SKILLS_SAID.defaultOff;
  if (settings.invariants !== null && !isInvariantsPath(settings.invariants)) return SKILLS_SAID.invariants;
  const read = (settings as { reviewersReadRepository?: unknown }).reviewersReadRepository;
  if (read !== undefined && typeof read !== "boolean") return SKILLS_SAID.unreadable;
  const imported = (settings as { imported?: unknown }).imported;
  if (imported !== undefined) {
    if (!Array.isArray(imported) || !imported.every((name) => typeof name === "string")) return SKILLS_SAID.unreadable;
    if (imported.length > MAX_IMPORTED_ON) return SKILLS_SAID.importedTooMany;
    if (!imported.every(sampleImportLive)) return IMPORT_SAID.notLive;
  }
  const defaultImport = (settings as { defaultImport?: unknown }).defaultImport;
  if (defaultImport !== undefined && (typeof defaultImport !== "string" || !Array.isArray(imported) || !imported.includes(defaultImport))) return SKILLS_SAID.defaultImportOff;
  const bindings = readBindings(settings.bindings);
  if (bindings === null) return SKILLS_SAID.bindings;
  // An earlier model is the one that took its place, and the rule is checked on that.
  return bindingsRefusal(currentBindings(bindings), settings.sameKindAllowed === true);
}

export const SKILLS_SETTINGS_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/settings/skills",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 500, body: { error: "the settings could not be read" } };
      if (scenario === "unreadable") {
        const body: SkillsSettingsData = {
          ...dataOf(true),
          repos: kept().map((one) => ({ ...one, settings: defaultRepoSkillSettings(), savedBy: null, savedAt: null })),
          unreadable: true,
        };
        return { status: 200, body };
      }
      // A member reads the skills; only an admin saves them (Team, step 4).
      if (sampleRole(scenario) === "member") return { status: 200, body: { ...dataOf(false), whyNot: SKILLS_SAID.adminsOnly } };
      return { status: 200, body: dataOf(scenario !== "empty") };
    },
  },
  {
    method: "PUT",
    path: "/api/settings/skills",
    async answer({ body, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "empty") return { status: 409, body: { error: SKILLS_SAID.noBucket } };
      const asked = typeof body === "object" && body !== null ? (body as { repo?: unknown; settings?: unknown }) : {};
      const one = kept().find((repo) => repo.repo === asked.repo);
      if (!one) return { status: 400, body: { error: SKILLS_SAID.noRepo } };
      const refused = refusalOf(asked.settings);
      if (refused !== null) return { status: 400, body: { error: refused } };
      // Someone else saved first: theirs is kept, and the next read shows it.
      const revision = (asked as { revision?: unknown }).revision;
      if (scenario === "stale" || (revision !== undefined && revision !== one.revision)) {
        repos = kept().map((repo) =>
          repo.repo === one.repo
            ? { ...repo, settings: { ...repo.settings, sameKindAllowed: !repo.settings.sameKindAllowed }, savedBy: "dev-kim", savedAt: new Date().toISOString(), revision: `${repo.key}-${Date.now()}` }
            : repo,
        );
        return { status: 409, body: { error: SKILLS_STALE } };
      }
      const { reviewersReadRepository: read, ...rest } = structuredClone(asked.settings) as RepoSkillSettings;
      // Kept as the server keeps it: off is left out.
      const settings: RepoSkillSettings = read === true ? { ...rest, reviewersReadRepository: true } : rest;
      repos = kept().map((repo) =>
        repo.repo === one.repo
          ? { ...repo, settings: { ...settings, off: [...settings.off].sort() }, savedBy: "sample-approver", savedAt: new Date().toISOString(), revision: `${repo.key}-${Date.now()}` }
          : repo,
      );
      return { status: 200, body: dataOf(true) };
    },
  },
];
