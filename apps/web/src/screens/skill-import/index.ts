import type { ScreenModule } from "../../lib/screens";
import { AddSkillPage, KeptSkillPage, ReadSkillPage } from "./pages";
import { NewerVersionPage } from "./Newer";

/** Add a skill from outside, its reading, and an imported skill's own page (docs/design/README.md, "Settings → Skills"). */
export const addSkillScreen: ScreenModule = { ready: true, Page: AddSkillPage };
export const readSkillScreen: ScreenModule = { ready: true, Page: ReadSkillPage };
export const keptSkillScreen: ScreenModule = { ready: true, Page: KeptSkillPage };
export const newerSkillScreen: ScreenModule = { ready: true, Page: NewerVersionPage };
