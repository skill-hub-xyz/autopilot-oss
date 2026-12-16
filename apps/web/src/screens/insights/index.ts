import type { ScreenModule } from "../../lib/screens";
import { InsightsPage } from "./InsightsPage";

/** Insights: where a ticket's time goes, what Autopilot ships and how well, for one person and for a team. */
export const screen: ScreenModule = { ready: true, Page: InsightsPage };
