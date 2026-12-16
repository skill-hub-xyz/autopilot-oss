import type { ScreenModule } from "../../lib/screens";
import { NewTaskPage } from "./NewTaskPage";

/** New task: the plain-words composer, the draft, Create and start. */
export const screen: ScreenModule = { ready: true, Page: NewTaskPage };
