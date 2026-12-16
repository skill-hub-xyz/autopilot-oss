import type { ScreenModule } from "../../lib/screens";
import { RunnersPage } from "./RunnersPage";

/** Runners: agent workers and GitHub Actions runs, failed-run detail. */
export const screen: ScreenModule = { ready: true, Page: RunnersPage };
