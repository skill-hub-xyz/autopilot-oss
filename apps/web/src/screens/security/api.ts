import {
  SECURITY_LIMITS,
  SECURITY_SAID,
  isFindingDetail,
  isFindingTicketResult,
  isFindingsData,
  isSendFindingsResult,
  isScanStarted,
  isSecurityReposData,
  isSecuritySettingsData,
} from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost, apiPut } from "../../api/client";
import type {
  FindingDetail,
  FindingStateRequest,
  FindingTicketRequest,
  FindingTicketResult,
  FindingsData,
  SaveSecuritySettingsRequest,
  ScanRequest,
  ScanStarted,
  SecurityReposData,
  SecuritySettingsData,
  SendFindingsRequest,
  SendFindingsResult,
} from "../../api/types";

/**
 * Security's calls to the server. The outline each answer must have is the shared package's
 * (`packages/core/src/screens/security.ts`), so the server and the screens hold to one.
 */

export const FINDINGS_KEY = "/api/security/findings";
export const SECURITY_REPOS_KEY = "/api/security/repositories";
export const SECURITY_SETTINGS_KEY = "/api/security/settings";
const SCANS_PATH = "/api/security/scans";
const SEND_PATH = "/api/security/send";

/** One finding's address on the server, which is also the key its answer is kept under. */
export const findingKey = (id: string) => `${FINDINGS_KEY}/${encodeURIComponent(id)}`;

/** The frame's key: the sidebar's count changes when a finding does. */
export const SHELL_KEY = "/api/shell";

/**
 * What a read comes to when the server has no Security: it is older than this screen. The app
 * goes on, and Security says it is not there yet.
 */
export interface NotThere {
  notThere: true;
}

export const isNotThere = (value: unknown): value is NotThere =>
  typeof value === "object" && value !== null && (value as { notThere?: unknown }).notThere === true;

/** What a server without a route says of it, and what one with a route not built yet says. */
const NO_ROUTE: readonly (string | null)[] = [null, "not found", "not built yet"];

async function orNotThere<T>(read: Promise<T>): Promise<T | NotThere> {
  try {
    return await read;
  } catch (cause) {
    const missing = cause instanceof ApiError && (cause.status === 404 || cause.status === 501) && NO_ROUTE.includes(cause.said);
    if (missing) return { notThere: true };
    throw cause;
  }
}

const SAID = SECURITY_SAID;

/** Said of a finding the server no longer has: a scan may have replaced it. */
export const FINDING_GONE = "That finding is not in the list any more.";

const GONE = { [SAID.noFinding]: FINDING_GONE };
const NO_BUCKET = { [SAID.noBucket]: "Autopilot has no bucket to keep security findings in yet." };
const BUSY = { [SAID.busy]: "Another change is being saved. Try again in a moment." };

const TICKET_REFUSED: Readonly<Record<string, string>> = {
  ...GONE,
  ...NO_BUCKET,
  ...BUSY,
  [SAID.hasTicket]: "It has a ticket already. Refresh to see it.",
  [SAID.notOpen]: "It is not open any more, so no ticket was made. Refresh to see where it stands.",
};

const SEND_REFUSED: Readonly<Record<string, string>> = {
  ...NO_BUCKET,
  ...BUSY,
  [SAID.noFinding]: "Those findings are not in the list any more. Refresh to see where they stand.",
};

const STATE_REFUSED: Readonly<Record<string, string>> = {
  ...GONE,
  ...NO_BUCKET,
  ...BUSY,
  [SAID.notOpen]: "It is not open any more. Refresh to see where it stands.",
  [SAID.notSetAside]: "It is neither accepted nor dismissed any more. Refresh to see where it stands.",
};

const SCAN_REFUSED: Readonly<Record<string, string>> = {
  ...NO_BUCKET,
  [SAID.noRepo]: "Autopilot cannot see that repository any more.",
  [SAID.scanning]: "A scan of this repository is going already.",
  [SAID.slotsFull]: "Every agent slot is in use. Try again when a run ends.",
  [SAID.lostStopping]: "Twenty or more earlier scans never reported, and their workers have not stopped yet. No scan starts until they have.",
  [SAID.nothingToScan]: "The repository's branch has no commit yet, so there is nothing to scan.",
  [SAID.noAddress]: "Autopilot does not know its own address yet, so the scan could not report back. Try again in a few minutes.",
};

const SETTINGS_REFUSED: Readonly<Record<string, string>> = {
  ...NO_BUCKET,
  ...BUSY,
  [SAID.noRepo]: "One of the repositories is not one Autopilot can see any more. Refresh, then save again.",
};

export const getFindings = (signal?: AbortSignal): Promise<FindingsData | NotThere> =>
  orNotThere(apiGet(FINDINGS_KEY, isFindingsData, signal));

export const getFinding = (id: string, signal?: AbortSignal): Promise<FindingDetail | NotThere> =>
  orNotThere(apiGet(findingKey(id), isFindingDetail, signal, GONE));

export const getSecurityRepos = (signal?: AbortSignal): Promise<SecurityReposData | NotThere> =>
  orNotThere(apiGet(SECURITY_REPOS_KEY, isSecurityReposData, signal));

export const getSecuritySettings = (signal?: AbortSignal): Promise<SecuritySettingsData | NotThere> =>
  orNotThere(apiGet(SECURITY_SETTINGS_KEY, isSecuritySettingsData, signal));

/** Makes a ticket for a finding; with `start`, sends it to Autopilot too. It answers the finding as it is now. */
export function makeTicket(id: string, start: boolean): Promise<FindingTicketResult> {
  const request: FindingTicketRequest = { start };
  return apiPost(`${findingKey(id)}/ticket`, request, isFindingTicketResult, TICKET_REFUSED);
}

/**
 * Sends the ticked findings to Autopilot: one ticket for each repository they are in, each
 * started as the Send sheet starts one. It answers what came of each repository.
 */
export function sendFindings(ids: readonly string[]): Promise<SendFindingsResult> {
  const request: SendFindingsRequest = { ids: [...ids] };
  return apiPost(SEND_PATH, request, isSendFindingsResult, SEND_REFUSED);
}

/** Accepts the risk until a day, dismisses the finding, or takes it back to new. It answers the finding as it is now. */
export function setFindingState(id: string, request: FindingStateRequest): Promise<FindingDetail> {
  return apiPost(`${findingKey(id)}/state`, request, isFindingDetail, STATE_REFUSED);
}

/** Starts a scan of one repository. It answers the repository as it is now: scanning. */
export function startScan(repo: string): Promise<ScanStarted> {
  const request: ScanRequest = { repo };
  return apiPost(SCANS_PATH, request, isScanStarted, SCAN_REFUSED);
}

/** Saves Security's settings, whole. It answers them as they are kept now. */
export function saveSecuritySettings(request: SaveSecuritySettingsRequest): Promise<SecuritySettingsData> {
  return apiPut(SECURITY_SETTINGS_KEY, request, isSecuritySettingsData, SETTINGS_REFUSED);
}

/** The longest reason a person may give. */
export const REASON_MAX = SECURITY_LIMITS.reason;
