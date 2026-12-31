import { safeReason } from "../../errors";
import { json } from "../../http";
import type { WebRoute } from "../route";
import { removeTool, saveTool, testTool } from "./actions";
import { chooseAdminKeyFor, getConnectorsConfig, putBackConnectorField, saveConnectorField, testAdminKey, testCredentials } from "./connector-actions";
import { connectorsData } from "./connectors";
import { MODELS_PATHS } from "@autopilot/core";
import { checkModel, getModels, removeModel, setDefaultModel } from "./models";
import { getRepoOwnSkills } from "./repo-own";
import { getRepositories, saveRepositories } from "./repositories";
import { getRunAuto, saveRunAuto } from "./run-auto";
import { getRunsAtOnce, saveRunsAtOnce } from "./runs-at-once";
import { addImported, getImported, getLook, lookAtSkill, askReading, removeImported } from "./skill-import";
import { getSkillsSettings, saveSkillsSettings } from "./skills";
import { askChange, getNewer, moveNewer, readNewer } from "./skill-newer";
import { getTools } from "./tools";

/** A save carries a token of up to 3,000 characters, and the rest is small. */
const SAVE_MAX_BYTES = 8_000;

/**
 * Settings: the connectors Autopilot runs on, the repositories it works on, the MCP servers
 * Claude may use in a run, and how many runs may go at once. Every one is the
 * organization's, so every one is an admin's: a member neither reads nor changes them
 * (web/route.ts, `admin`). Every page still names the repositories from the frame's data.
 */
export const SETTINGS_ROUTES: readonly WebRoute[] = [
  {
    method: "GET",
    path: "/api/settings/connectors",
    admin: true,
    handle: async ({ deps }) => {
      try {
        return json(200, await connectorsData(deps));
      } catch (error) {
        deps.recent.note("GET /api/settings/connectors", `failed: ${safeReason(error)}`);
        return json(500, { error: "the connectors could not be checked" });
      }
    },
  },
  { method: "GET", path: "/api/settings/connectors/config", admin: true, handle: getConnectorsConfig },
  { method: "POST", path: "/api/settings/connectors/:field/save", admin: true, maxBytes: SAVE_MAX_BYTES, handle: saveConnectorField },
  { method: "POST", path: "/api/settings/connectors/:field/put-back", admin: true, handle: putBackConnectorField },
  { method: "POST", path: "/api/settings/connectors/test", admin: true, handle: testCredentials },
  { method: "POST", path: "/api/settings/connectors/:field/test", admin: true, handle: testAdminKey },
  { method: "POST", path: "/api/settings/connectors/:field/key", admin: true, maxBytes: 1_000, handle: chooseAdminKeyFor },
  { method: "GET", path: "/api/settings/tools", admin: true, handle: async ({ deps }) => await getTools(deps) },
  { method: "POST", path: "/api/settings/tools", admin: true, maxBytes: SAVE_MAX_BYTES, handle: saveTool },
  { method: "POST", path: "/api/settings/tools/:id/test", admin: true, handle: testTool },
  { method: "POST", path: "/api/settings/tools/:id/remove", admin: true, handle: removeTool },
  // The repositories Autopilot works on (repositories.ts). A list of twenty, each with its paths, is far under this.
  { method: "GET", path: "/api/settings/repositories", admin: true, handle: getRepositories },
  { method: "PUT", path: "/api/settings/repositories", admin: true, maxBytes: 200_000, handle: saveRepositories },
  { method: "GET", path: "/api/settings/runs-at-once", admin: true, handle: async ({ deps }) => await getRunsAtOnce(deps) },
  { method: "POST", path: "/api/settings/runs-at-once", admin: true, handle: saveRunsAtOnce },
  // Settings, Runs' two switches that let Autopilot answer by itself (run-auto.ts).
  { method: "GET", path: "/api/settings/run-auto", admin: true, handle: async ({ deps }) => await getRunAuto(deps) },
  { method: "POST", path: "/api/settings/run-auto", admin: true, maxBytes: 1_000, handle: saveRunAuto },
  // The Claude models an admin added (models.ts). Every page gets the list with the frame, members too.
  { method: "GET", path: MODELS_PATHS.read, admin: true, handle: getModels },
  { method: "POST", path: MODELS_PATHS.check, admin: true, maxBytes: 1_000, handle: checkModel },
  { method: "POST", path: MODELS_PATHS.remove, admin: true, maxBytes: 1_000, handle: removeModel },
  { method: "POST", path: MODELS_PATHS.default, admin: true, maxBytes: 1_000, handle: setDefaultModel },
  // The library is read by everyone (a member sees it, without its controls); only an admin changes it.
  { method: "GET", path: "/api/settings/skills", handle: getSkillsSettings },
  { method: "PUT", path: "/api/settings/skills", admin: true, handle: saveSkillsSettings },
  // A repository's own skills and rules files, as its default branch has them (repo-own.ts): read by everyone too.
  { method: "GET", path: "/api/settings/skills/repos/:repo", handle: getRepoOwnSkills },
  // Add a skill from outside (skill-import.ts).
  { method: "POST", path: "/api/settings/skills/look", admin: true, maxBytes: 2_000, handle: lookAtSkill },
  { method: "GET", path: "/api/settings/skills/looks/:look", admin: true, handle: getLook },
  { method: "POST", path: "/api/settings/skills/imported", admin: true, maxBytes: 1_000, handle: addImported },
  { method: "GET", path: "/api/settings/skills/imported/:name", admin: true, handle: getImported },
  { method: "POST", path: "/api/settings/skills/imported/:name/remove", admin: true, handle: removeImported },
  { method: "POST", path: "/api/settings/skills/copies/:copy/read", admin: true, handle: askReading },
  // A newer version of an imported skill (skill-newer.ts).
  { method: "GET", path: "/api/settings/skills/imported/:name/newer", admin: true, handle: getNewer },
  { method: "POST", path: "/api/settings/skills/imported/:name/newer/read", admin: true, handle: readNewer },
  { method: "POST", path: "/api/settings/skills/imported/:name/newer/move", admin: true, maxBytes: 1_000, handle: moveNewer },
  { method: "POST", path: "/api/settings/skills/changes/:from/:to/read", admin: true, handle: askChange },
];
