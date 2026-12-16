import type { ScreenModule } from "../../lib/screens";
import { RunPage } from "./RunPage";

/** Live run: the activity stream, the now bar, the phase bar, the plan, the changes, Stop run. */
export const screen: ScreenModule = { ready: true, Page: RunPage };
