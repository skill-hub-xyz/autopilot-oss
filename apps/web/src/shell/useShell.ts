import { getShell } from "../api/client";
import { useResource, type Resource } from "../api/resource";
import type { ShellData } from "../api/types";

/** How often the frame asks again: the badges and the slot meter are never much older. */
export const SHELL_REFRESH_MS = 30_000;

/** The frame's data. A failure leaves the last answer, or no badges and no meter at all. */
export function useShell(): Resource<ShellData> {
  return useResource("/api/shell", getShell, { refreshMs: SHELL_REFRESH_MS });
}
