import type { ScreenModule } from "../../lib/screens";
import { EnvironmentsPage } from "./EnvironmentsPage";

/** Environments: live status per service, its commit, uptime and last deploy. */
export const screen: ScreenModule = { ready: true, Page: EnvironmentsPage };
