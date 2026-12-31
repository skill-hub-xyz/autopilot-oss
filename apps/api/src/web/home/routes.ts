import type { SearchResults } from "@autopilot/core";
import { json } from "../../http";
import type { WebRoute } from "../route";
import { tokenWelcome } from "../team/claude-token";
import { unlinkedFor } from "../team/link";
import { ownView, viewOf } from "../team/mine";
import { searchFor } from "../team/shown";
import { withReviewAsks } from "../reviews/lists";
import { homeScreen } from "./screen";
import { search } from "./search";

/** Home: the endpoints. */
export const HOME_ROUTES: readonly WebRoute[] = [
  {
    method: "GET",
    path: "/api/home",
    handle: async (call) => {
      const [home, unlinked, token] = await Promise.all([
        // With the reviews asked of the person: Needs your review (reviews/lists.ts).
        homeScreen(call.deps, await viewOf(call)).then((read) => withReviewAsks(call.deps, read, call.who)),
        unlinkedFor(call),
        tokenWelcome(call.deps, call.who),
      ]);
      return json(200, { ...home, ...(unlinked === null ? {} : { unlinked }), ...(token === null ? {} : { token }) });
    },
  },
  {
    method: "GET",
    path: "/api/search",
    // A member does not find another person's tickets: opening one would only say whose it is.
    handle: async ({ query, who, deps }) => {
      const found = await search(query, who.login, deps);
      if (who.role === "admin" || found.statusCode !== 200) return found;
      return json(200, await searchFor(deps, JSON.parse(found.body) as SearchResults, await ownView(deps, who)));
    },
  },
];
