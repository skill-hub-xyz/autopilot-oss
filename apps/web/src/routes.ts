import type { DestinationKey } from "./api/types";
import { matchRoute, type Params } from "./lib/router";
import type { ScreenModule } from "./lib/screens";
import { screen as development } from "./screens/development";
import { screen as environments } from "./screens/environments";
import { screen as feature } from "./screens/feature";
import { screen as home } from "./screens/home";
import { screen as insights } from "./screens/insights";
import { screen as newTask } from "./screens/new-task";
import { screen as releases } from "./screens/releases";
import { screen as run } from "./screens/run";
import { screen as runLog } from "./screens/run-log";
import { screen as runners } from "./screens/runners";
import { findingScreen, screen as security } from "./screens/security";
import { screen as usage } from "./screens/usage";
import { screen as settings } from "./screens/settings";
import { addSkillScreen, keptSkillScreen, newerSkillScreen, readSkillScreen } from "./screens/skill-import";

/**
 * Every address the app has. Each screen is in
 * `screens/<folder>/`, and says there whether it is built. An address whose screen is not
 * built is an address of nothing.
 */
export interface AppRoute {
  /** For example /features/:key. A part that starts with ":" is named. */
  path: string;
  /** The page's name in the browser tab. */
  title: (params: Params) => string;
  /** The sidebar entry the page belongs under. "new" is the New task button. */
  under: DestinationKey | "new";
  screen: ScreenModule;
}

export const ROUTES: readonly AppRoute[] = [
  { path: "/", title: () => "Home", under: "home", screen: home },
  { path: "/new", title: () => "New task", under: "new", screen: newTask },
  { path: "/run/:ticket", title: ({ ticket }) => `${ticket} · Live run`, under: "development", screen: run },
  { path: "/development", title: () => "Development", under: "development", screen: development },
  { path: "/features/:key", title: ({ key }) => `${key} · Feature`, under: "development", screen: feature },
  { path: "/runners", title: () => "Runners", under: "runners", screen: runners },
  { path: "/runners/:id", title: () => "Run log · Runners", under: "runners", screen: runLog },
  { path: "/releases", title: () => "Releases", under: "releases", screen: releases },
  { path: "/environments", title: () => "Environments", under: "environments", screen: environments },
  { path: "/insights", title: () => "Insights", under: "insights", screen: insights },
  { path: "/usage", title: () => "Usage", under: "usage", screen: usage },
  { path: "/security", title: () => "Security", under: "security", screen: security },
  { path: "/security/findings/:id", title: () => "Finding · Security", under: "security", screen: findingScreen },
  { path: "/settings", title: () => "Settings", under: "settings", screen: settings },
  { path: "/settings/skills/add", title: () => "Add a skill · Settings", under: "settings", screen: addSkillScreen },
  { path: "/settings/skills/add/:look", title: () => "Read it · Add a skill", under: "settings", screen: readSkillScreen },
  { path: "/settings/skills/imported/:name", title: ({ name }) => `${name} · Skills`, under: "settings", screen: keptSkillScreen },
  { path: "/settings/skills/imported/:name/newer", title: ({ name }) => `A newer version · ${name}`, under: "settings", screen: newerSkillScreen },
];

/** The paths that open a page, for the links between screens. */
export const PATHS = {
  home: "/",
  newTask: "/new",
  run: "/run/:ticket",
  development: "/development",
  feature: "/features/:key",
  runners: "/runners",
  runLog: "/runners/:id",
  releases: "/releases",
  environments: "/environments",
  insights: "/insights",
  usage: "/usage",
  security: "/security",
  finding: "/security/findings/:id",
  settings: "/settings",
  skillAdd: "/settings/skills/add",
  skillRead: "/settings/skills/add/:look",
  skillImported: "/settings/skills/imported/:name",
  skillNewer: "/settings/skills/imported/:name/newer",
} as const;

/** The built page an address opens, with its named parts; null when it opens none. */
export function routeFor(path: string): { route: AppRoute; params: Params } | null {
  for (const route of ROUTES) {
    if (!route.screen.ready) continue;
    const params = matchRoute(route.path, path);
    if (params) return { route, params };
  }
  return null;
}

/** Whether a page is built, so that a link to it may be shown. */
export const isReady = (path: (typeof PATHS)[keyof typeof PATHS]) =>
  ROUTES.some((route) => route.path === path && route.screen.ready);
