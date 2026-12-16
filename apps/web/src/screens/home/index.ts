import type { ScreenModule } from "../../lib/screens";
import { HomePage } from "./HomePage";
import { HomeSearch } from "./Search";

/** Home, and its search at the start of the top bar. */
export const screen: ScreenModule = { ready: true, Page: HomePage, TopStart: HomeSearch };
