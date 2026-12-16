import type { WebRoute } from "../route";
import { pushKeyAnswer, pushState, testPush, turnPushOff, turnPushOn } from "./alerts";

/** Alerts on a person's computer when Claude asks, with Autopilot open or not. */
export const ALERTS_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/alerts/push", handle: ({ deps }) => pushKeyAnswer(deps) },
  { method: "POST", path: "/api/alerts/push", handle: ({ body, who, request, deps }) => turnPushOn(body, who, request, deps) },
  { method: "POST", path: "/api/alerts/push/off", handle: ({ body, who, deps }) => turnPushOff(body, who.login, deps) },
  { method: "POST", path: "/api/alerts/push/state", handle: ({ body, who, deps }) => pushState(body, who, deps) },
  { method: "POST", path: "/api/alerts/push/test", handle: ({ body, who, request, deps }) => testPush(body, who, request, deps) },
];
