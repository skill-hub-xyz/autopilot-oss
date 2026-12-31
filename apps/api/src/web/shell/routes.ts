import { STAMP_PATH, stampAnswer } from "../../stamp";
import type { WebRoute } from "../route";
import { loadShell, setPause } from "./shell";

/**
 * The frame around every screen: the sidebar's data, the pause switch, and the stamp that tells
 * an open page something changed (stamp.ts).
 */
export const SHELL_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/shell", handle: ({ deps, who }) => loadShell(deps, who) },
  // The stamp as the call looked at it before letting the person in: read once (web.ts).
  { method: "GET", path: STAMP_PATH, handle: async ({ stamp }) => stampAnswer(stamp) },
  // Pausing stops new work for everyone: an admin's call. A member sees whether it is paused.
  { method: "POST", path: "/api/pause", admin: true, handle: ({ body, who, deps }) => setPause(body, who.login, deps) },
];
