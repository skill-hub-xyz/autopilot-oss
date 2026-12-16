import type { ComponentType } from "react";
import type { Params } from "./router";

/**
 * What each screen's folder gives the router, from its `index.ts`. The route table is in
 * routes.ts.
 */
export interface ScreenModule {
  /**
   * Whether the screen is built. One that is not is left out of the sidebar and of the app:
   * its address is "not found". No page says "not built yet". The pull request that builds the
   * screen turns this on.
   */
  ready: boolean;
  /** The page, given the address's named parts. */
  Page: ComponentType<{ params: Params }>;
  /** What the page puts at the start of the top bar, such as Home's search. Most put nothing. */
  TopStart?: ComponentType<{ params: Params }>;
}
