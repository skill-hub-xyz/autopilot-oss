import type { ScreenModule } from "../../lib/screens";
import { FindingPage } from "./FindingPage";
import { SecurityPage } from "./SecurityPage";

/** Security: what the scans found in every repository, and the repositories with their scans. */
export const screen: ScreenModule = { ready: true, Page: SecurityPage };

/** A finding's own page. */
export const findingScreen: ScreenModule = { ready: true, Page: FindingPage };
