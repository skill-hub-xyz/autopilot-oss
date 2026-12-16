import type { ScreenModule } from "../../lib/screens";
import { DevelopmentPage } from "./DevelopmentPage";

/** Development: features across repos, open pull requests, tickets and commits. */
export const screen: ScreenModule = { ready: true, Page: DevelopmentPage };
