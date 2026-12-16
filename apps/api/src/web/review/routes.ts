import type { WebRoute } from "../route";
import { askCodex } from "./ask";

/** Ask Codex: the endpoint. The task's own calls are in tasks/review.ts. */
export const REVIEW_ROUTES: readonly WebRoute[] = [{ method: "POST", path: "/api/pulls/review", handle: askCodex }];
