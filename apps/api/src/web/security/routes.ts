import type { WebRoute } from "../route";
import { makeTicket, moveFinding, sendFindings } from "./actions";
import { listFindings, showFinding } from "./findings";
import { listRepositories } from "./repositories";
import { startScan } from "./scans";
import { saveSettings, showSettings } from "./settings";

/**
 * Security's calls, as the web app's contract names them (packages/core/src/screens/security.ts).
 *
 * What every handler keeps to, because the web app's checks refuse an answer that does not:
 * - a refusal is one of SECURITY_SAID's sentences, word for word (`refuse` in store.ts gives
 *   each its status, and `answering` turns what the store throws into them);
 * - an answer is made with the mappers in @autopilot/core/security (toRow, toDetail,
 *   toFindingsData, toRepo, toSettingsData), which cut everything to the contract's limits and
 *   let no link through that is not https.
 */
export const SECURITY_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/security/findings", handle: listFindings },
  { method: "GET", path: "/api/security/findings/:id", handle: showFinding },
  { method: "POST", path: "/api/security/findings/:id/ticket", handle: makeTicket },
  // Accepting a finding's risk, dismissing it or taking either back changes what everyone sees:
  // a security call for the whole organization, so an admin's. Making a ticket is anyone's.
  { method: "POST", path: "/api/security/findings/:id/state", admin: true, handle: moveFinding },
  // The findings ticked in the list, sent to Autopilot: one ticket for each repository.
  { method: "POST", path: "/api/security/send", handle: sendFindings },
  { method: "GET", path: "/api/security/repositories", handle: listRepositories },
  { method: "POST", path: "/api/security/scans", handle: startScan },
  // Security's settings are the organization's: an admin's to read and change.
  { method: "GET", path: "/api/security/settings", admin: true, handle: showSettings },
  // The whole setting, as it is to be kept: each repository's own schedule among it.
  { method: "PUT", path: "/api/security/settings", admin: true, maxBytes: 64_000, handle: saveSettings },
];
