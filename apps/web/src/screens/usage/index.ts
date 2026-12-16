import type { ScreenModule } from "../../lib/screens";
import { UsagePage } from "./UsagePage";

/** Usage: what Autopilot's runs used, by company and model, and the Claude plan's limit. */
export const screen: ScreenModule = { ready: true, Page: UsagePage };
