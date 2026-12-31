import { isRecord } from "@autopilot/core";

/**
 * Settings a person changes in the web app, one JSON document each in the bucket's
 * `config/` folder:
 *
 * - `pause`: while it says paused, no new run starts.
 * - `mcp`: the MCP servers Claude may use, without their tokens (Settings).
 * - `flaky`: GitHub Actions runs a person marked as flaky (Runners).
 * - `runs-at-once`: how many worker tasks may go at once, or no limit (Settings: see
 *   web/settings/runs-at-once.ts).
 * - `run-auto`: Settings, Runs' two switches that let Autopilot approve a reviewed plan and take
 *   Claude's recommended answers by itself, both off by default (web/settings/run-auto.ts).
 * - `push-key` and `push`: Autopilot's push key and the browsers that take alerts, read and
 *   written with conditional writes in web/alerts/push.ts (docs/alerts.md).
 * - `connectors`: the team key a person set, and what may be shown of each credential saved in
 *   Settings, Connectors, without its value (web/settings/connector-config.ts).
 * - `repositories`: the repositories Autopilot works on, as an admin set them in Settings,
 *   Repositories (web/settings/repositories.ts).
 * - `models`: the Claude models an admin added in Settings, Models, the default, and the last
 *   check of a model (web/settings/models.ts).
 * - `install-seed`: put there by hand by an install that had its repositories, Linear team and
 *   production view in Autopilot's code before they were settings: each setting that is missing
 *   is taken from it (web/settings/install-seed.ts).
 *
 * Without a bucket there are no settings to read: Autopilot runs as it always has, and a
 * change is refused rather than kept in one copy's memory, where the next call might not see it.
 */
export type ConfigName = "pause" | "mcp" | "flaky" | "runs-at-once" | "run-auto" | "connectors" | "repositories" | "install-seed" | "models";

/** What a conditional write must find: nothing yet, or the version read. */
export type WriteCondition = { ifNoneMatch: "*" } | { ifMatch: string };

export interface ConfigStore {
  /** The document, or null when it was never written. Throws when the bucket cannot be read. */
  get(name: ConfigName): Promise<unknown>;
  put(name: ConfigName, value: unknown): Promise<void>;
  /**
   * The document with its version, null when it was never written, and a write that lands only
   * when the condition holds: the new version, or null when it did not and nothing was written.
   * Both buckets have them (S3, and files on a volume); a test's stand-in may not.
   */
  getTagged?(name: ConfigName): Promise<{ value: unknown; etag: string } | null>;
  putIf?(name: ConfigName, value: unknown, condition: WriteCondition): Promise<string | null>;
}

/** The part of an object store the settings need. ObjectStore in @autopilot/connectors has it. */
export interface JsonObjects {
  getJson(key: string): Promise<unknown>;
  putJson(key: string, value: unknown): Promise<void>;
  getJsonTagged?(key: string): Promise<{ value: unknown; etag: string } | null>;
  putJsonIf?(key: string, value: unknown, condition: WriteCondition): Promise<string | null>;
}

export function configStore(objects: JsonObjects): ConfigStore {
  const keyOf = (name: ConfigName) => `config/${name}.json`;
  const conditional =
    typeof objects.getJsonTagged === "function" && typeof objects.putJsonIf === "function"
      ? {
          getTagged: (name: ConfigName) => objects.getJsonTagged!(keyOf(name)),
          putIf: (name: ConfigName, value: unknown, condition: WriteCondition) => objects.putJsonIf!(keyOf(name), value, condition),
        }
      : {};
  return {
    get: (name) => objects.getJson(keyOf(name)),
    put: (name, value) => objects.putJson(keyOf(name), value),
    ...conditional,
  };
}

/** For tests: settings kept in memory, with conditional writes as the bucket's: a version is its JSON. */
export function memoryConfigStore(start: Partial<Record<ConfigName, unknown>> = {}): ConfigStore & {
  saved: Partial<Record<ConfigName, unknown>>;
} {
  const saved: Partial<Record<ConfigName, unknown>> = structuredClone(start);
  const tagOf = (value: unknown) => JSON.stringify(value);
  return {
    saved,
    get: async (name) => structuredClone(saved[name] ?? null),
    put: async (name, value) => {
      saved[name] = structuredClone(value);
    },
    getTagged: async (name) => (saved[name] === undefined ? null : { value: structuredClone(saved[name]), etag: tagOf(saved[name]) }),
    putIf: async (name, value, condition) => {
      const there = saved[name];
      const holds = "ifNoneMatch" in condition ? there === undefined : there !== undefined && tagOf(there) === condition.ifMatch;
      if (!holds) return null;
      saved[name] = structuredClone(value);
      return tagOf(value);
    },
  };
}

export interface PauseState {
  paused: boolean;
  /** Who paused or resumed it last, by GitHub login. */
  by: string | null;
  /** ISO 8601 */
  at: string | null;
}

const NOT_PAUSED: PauseState = { paused: false, by: null, at: null };

/**
 * Whether Autopilot is paused. No store, or nothing written: not paused, since nothing could
 * have paused it. A store that cannot be read, or a setting that is there but cannot be
 * understood, throws: the caller decides whether that stops it.
 */
export async function readPause(store: ConfigStore | null): Promise<PauseState> {
  if (!store) return NOT_PAUSED;
  const value = await store.get("pause");
  if (value === null || value === undefined) return NOT_PAUSED;
  if (!isRecord(value) || typeof value.paused !== "boolean") {
    throw new Error("the saved pause setting cannot be read");
  }
  return {
    paused: value.paused,
    by: typeof value.by === "string" ? value.by : null,
    at: typeof value.at === "string" ? value.at : null,
  };
}

export async function writePause(
  store: ConfigStore,
  paused: boolean,
  by: string,
  now: number,
): Promise<PauseState> {
  const state: PauseState = { paused, by, at: new Date(now).toISOString() };
  await store.put("pause", state);
  return state;
}
