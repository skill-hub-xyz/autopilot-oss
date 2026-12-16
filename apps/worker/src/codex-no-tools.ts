import { writeFile } from "node:fs/promises";
import type { Exec } from "./exec";

/**
 * Codex with no tool that can act: how Codex reads a skill from outside (modes/skill-reading.ts).
 * Reviews are not touched: they read the tree beside them, so they keep Codex's tools and rely on
 * its sandbox.
 *
 * A reading starts by itself on text a stranger wrote for a model to read. If that text fools
 * Codex into running something, it runs beside Codex's own process, which holds the API key. So
 * the reading's Codex is offered no tool that runs a command, reads or writes a file, fetches a
 * page, searches the web, drives a browser or a computer, or talks to an app, a plugin or an MCP
 * server. Taken from the pinned Codex itself (0.174.0, `codex features list` and
 * `codex debug models`), the tools come from two places:
 *
 * - its features, each switched off by name below; and
 * - its model catalog, where each model says how tools are offered: `tool_mode` "code_mode_only"
 *   puts everything behind one `exec` tool that runs JavaScript calling the others, `shell_type`
 *   gives a command tool, `apply_patch_tool_type` a file-editing one, and
 *   `experimental_supported_tools` and `multi_agent_version` add more. The reading's Codex is
 *   given its own catalog, the pinned Codex's own with those switched off in every model.
 *
 * `--strict-config` makes Codex refuse any of these settings it no longer knows, so a later
 * Codex that renames one fails the reading rather than quietly offering a tool. What is offered
 * is proven against the real Codex in the worker's image (test/codex-no-tools-real.test.ts),
 * where an unknown tool fails the test. The one tool left, request_user_input, asks the person a
 * question and can do nothing else; Codex offers it only in its plan mode.
 */

/** The pinned Codex's features that give a tool, or run something on their own. */
export const NO_TOOL_FEATURES = [
  "shell_tool",
  "unified_exec",
  "unified_exec_tty",
  "code_mode_host",
  "multi_agent",
  "sleep_tool",
  "view_image",
  "apps",
  "plugins",
  "remote_plugin",
  "hooks",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_browser",
  "in_app_local_automation",
  "computer_use",
  "image_generation",
  "tool_suggest",
  "goals",
  "workspace_dependencies",
  "skill_mcp_dependency_install",
  // Not a tool: with an API key, Codex asks the API for its models and may take their ways of
  // offering tools from there. The catalog below stops that too; this is the second guard.
  "api_key_model_discovery",
] as const;

/** Each model's way of being offered tools, switched off. */
const NO_TOOL_MODEL = {
  tool_mode: null,
  shell_type: "disabled",
  apply_patch_tool_type: null,
  experimental_supported_tools: [],
  supports_search_tool: false,
  multi_agent_version: null,
} as const;

/** The pinned Codex's own catalog (`codex debug models`), every model in it offering no tool. Null: not a catalog. */
export function toolLessCatalog(raw: string): string | null {
  let catalog: unknown;
  try {
    catalog = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof catalog !== "object" || catalog === null || !Array.isArray((catalog as { models?: unknown }).models)) return null;
  const models = (catalog as { models: unknown[] }).models;
  if (models.length === 0 || !models.every((model) => typeof model === "object" && model !== null && typeof (model as { slug?: unknown }).slug === "string")) {
    return null;
  }
  return JSON.stringify({ ...catalog, models: models.map((model) => ({ ...(model as object), ...NO_TOOL_MODEL })) });
}

/** The arguments that start Codex with no tool, given where its tool-less catalog is. */
export function noToolArgs(catalogFile: string): string[] {
  return [
    "--strict-config",
    ...NO_TOOL_FEATURES.flatMap((feature) => ["--disable", feature]),
    "-c",
    'web_search="disabled"',
    "-c",
    // A TOML string: the path is the task's own, with no quote or backslash in it.
    `model_catalog_json=${JSON.stringify(catalogFile)}`,
  ];
}

/**
 * Writes the tool-less catalog where Codex can read it, from the pinned Codex's own, asked as the
 * reviewer with no key. Gives the arguments, or why they could not be made: then the reading
 * fails, and Codex is never started with its tools.
 */
export async function prepareNoTools(
  exec: Exec,
  options: { command: readonly string[] | undefined; catalogFile: string; home: string; path: string; uid?: number; gid?: number; cwd: string },
): Promise<string[] | { why: string }> {
  const [program, ...prefix] = options.command ?? [];
  if (!program) return { why: "Codex is not installed in the worker." };
  if (/["\\\n]/.test(options.catalogFile)) return { why: "The catalog's path cannot be given to Codex." };
  const listed = await exec(program, [...prefix, "debug", "models"], {
    cwd: options.cwd,
    uid: options.uid,
    gid: options.gid,
    env: { PATH: options.path, HOME: options.home, LANG: "C.UTF-8", TERM: "dumb" },
    timeoutMs: 60_000,
    maxBytes: 8_000_000,
    keep: "head",
  });
  if (listed.code !== 0) return { why: "Codex's model catalog could not be read." };
  const catalog = toolLessCatalog(listed.stdout);
  if (catalog === null) return { why: "Codex's model catalog was not one." };
  await writeFile(options.catalogFile, catalog, { mode: 0o644 });
  return noToolArgs(options.catalogFile);
}
