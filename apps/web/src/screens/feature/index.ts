import type { ScreenModule } from "../../lib/screens";
import { FeaturePage } from "./FeaturePage";

/** Feature detail: one row per repo, the evidence, the thread, the runs. */
export const screen: ScreenModule = { ready: true, Page: FeaturePage };
