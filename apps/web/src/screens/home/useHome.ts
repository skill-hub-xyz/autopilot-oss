import { useResource, type Resource } from "../../api/resource";
import type { HomeScreen } from "../../api/types";
import { getHomeScreen, homePath } from "./api";
import type { Shown } from "../mine";

/** How often Home asks again while the page is looked at. Its data is never much older. */
export const REFRESH_MS = 60_000;

export type HomeState = Resource<HomeScreen>;

/**
 * Loads Home, again on `reload`, and again every minute while the page is in view. A tab in
 * the background asks nothing, and asks at once when it is looked at after a minute or more.
 */
export function useHome(everyone: Shown | boolean = null): HomeState {
  return useResource(homePath(everyone), (signal) => getHomeScreen(signal, everyone), { refreshMs: REFRESH_MS });
}
