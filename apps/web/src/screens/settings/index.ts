import type { ScreenModule } from "../../lib/screens";
import { SettingsPage } from "./SettingsPage";

/** Settings: the organization's tabs for an admin (Team among them), a member's own account for a member. */
export const screen: ScreenModule = { ready: true, Page: SettingsPage };
