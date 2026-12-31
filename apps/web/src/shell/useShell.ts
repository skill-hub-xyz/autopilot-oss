import { getShell } from "../api/client";
import { useResource, type Resource } from "../api/resource";
import type { ShellData } from "../api/types";
import { holdFrameModels } from "./models";

/** How often the frame asks again: the badges and the slot meter are never much older. */
export const SHELL_REFRESH_MS = 30_000;

/** The frame as it arrives: its models are in force in this page's copy of core before any page shows it (models.ts). */
async function loadShell(signal: AbortSignal): Promise<ShellData> {
  const shell = await getShell(signal);
  holdFrameModels(shell);
  return shell;
}

/** The frame's data. A failure leaves the last answer, or no badges and no meter at all. */
export function useShell(): Resource<ShellData> {
  return useResource("/api/shell", loadShell, { refreshMs: SHELL_REFRESH_MS });
}
