import type { ScreenModule } from "../../lib/screens";
import { ReleasesPage } from "./ReleasesPage";

/** Releases: production deploys per repo, what ships on the next merge. */
export const screen: ScreenModule = { ready: true, Page: ReleasesPage };
