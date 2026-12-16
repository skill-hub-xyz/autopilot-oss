import type { ScreenModule } from "../../lib/screens";
import { RunLogPage } from "./RunLogPage";

/** Run log: any run of Runners, opened as GitHub shows its logs. */
export const screen: ScreenModule = { ready: true, Page: RunLogPage };
