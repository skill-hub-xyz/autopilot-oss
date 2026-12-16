import type { ComponentType } from "react";
import type { DestinationKey } from "../api/types";
import {
  DevelopmentIcon,
  EnvironmentsIcon,
  HomeIcon,
  InsightsIcon,
  ReleasesIcon,
  RunnersIcon,
  SecurityIcon,
  SettingsIcon,
  UsageIcon,
} from "../components/icons";
import { PATHS, isReady } from "../routes";

export interface Destination {
  key: DestinationKey;
  path: string;
  label: string;
  Icon: ComponentType;
}

/** The nine places in the sidebar, in its order, under the New task button. */
export const DESTINATIONS: readonly Destination[] = [
  { key: "home", path: PATHS.home, label: "Home", Icon: HomeIcon },
  { key: "development", path: PATHS.development, label: "Development", Icon: DevelopmentIcon },
  { key: "runners", path: PATHS.runners, label: "Runners", Icon: RunnersIcon },
  { key: "releases", path: PATHS.releases, label: "Releases", Icon: ReleasesIcon },
  { key: "environments", path: PATHS.environments, label: "Environments", Icon: EnvironmentsIcon },
  { key: "insights", path: PATHS.insights, label: "Insights", Icon: InsightsIcon },
  { key: "usage", path: PATHS.usage, label: "Usage", Icon: UsageIcon },
  { key: "security", path: PATHS.security, label: "Security", Icon: SecurityIcon },
  { key: "settings", path: PATHS.settings, label: "Settings", Icon: SettingsIcon },
];

/** What the sidebar lists: the screens that are built. No page says "not built yet". */
export const SHOWN: readonly Destination[] = DESTINATIONS.filter((destination) =>
  isReady(destination.path as (typeof PATHS)[keyof typeof PATHS]),
);

export const HOME_PATH = PATHS.home;
