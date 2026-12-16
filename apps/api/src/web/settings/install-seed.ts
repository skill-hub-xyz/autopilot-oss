import { isRecord } from "@autopilot/core";
import type { UiEnv } from "../../config";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";

/**
 * The install seed: one document an install puts in its bucket by hand, config/install-seed.json,
 * when it had these written in Autopilot's code before they were settings. Each part is read
 * only while its own setting is missing, so the install goes on exactly as before, and a
 * person's change in Settings is never written over:
 *
 *   {
 *     "repositories": [ ... ],          Settings, Repositories (web/settings/repositories.ts)
 *     "linearTeam": "ENG",              Settings, Connectors' Linear team (connector-config.ts)
 *     "production": {                   the production view (Environments, Releases, Home):
 *       "cluster": "...",               used where PROD_ECS_CLUSTER, PROD_API_HOST and
 *       "apiHost": "api.example.com",   PROD_WEB_HOST are not set; each variable that is
 *       "webHost": "example.com"        set wins
 *     }
 *   }
 *
 * The repositories and the team are written into their settings once; the production view's
 * values are only read, as there is no setting of them to write. A new install has no seed.
 */

export const SEED_FILE = "config/install-seed.json";
/** Who a setting written from the seed is put down to. */
export const SEEDED_BY = "autopilot";
/** How long a copy goes by the seed it read, or by there being none, before it reads it again. */
const SEED_TTL_MS = 60_000;
/** How long a call waits for the seed for the production view's values: they decide nothing else. */
const PRODUCTION_WAIT_MS = 400;

export interface InstallSeed {
  /** As kept: checked where it is used (core's checkRepositories). Undefined: none in the seed. */
  repositories?: unknown;
  linearTeam: string | null;
  production: { cluster: string | null; apiHost: string | null; webHost: string | null };
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/** The seed as kept. Null when there is none, or it is not an object. */
export function installSeedOf(value: unknown): InstallSeed | null {
  if (!isRecord(value)) return null;
  const production = isRecord(value.production) ? value.production : {};
  return {
    ...(value.repositories === undefined ? {} : { repositories: value.repositories }),
    linearTeam: text(value.linearTeam),
    production: { cluster: text(production.cluster), apiHost: text(production.apiHost), webHost: text(production.webHost) },
  };
}

/**
 * The seed, read once a minute at most by each copy, its absence too. Null without a bucket.
 * Throws when the bucket cannot be read: nothing is guessed then.
 */
export async function installSeed(deps: Deps): Promise<InstallSeed | null> {
  const store = deps.ui.store;
  if (!store) return null;
  const memory = deps.webMemory;
  const kept = memory.seed;
  if (kept && deps.now() - kept.at < SEED_TTL_MS) return kept.seed;
  // Calls that ask at the same moment share one read.
  const going = reading.get(memory);
  if (going) return going;
  const read = (async () => {
    try {
      const seed = installSeedOf(await store.get("install-seed"));
      memory.seed = { at: deps.now(), seed };
      return seed;
    } catch (error) {
      // Said once a minute at most, however many calls it fails.
      if (memory.seedFailedAt === undefined || deps.now() - memory.seedFailedAt >= SEED_TTL_MS) {
        deps.recent.note("install seed", `${SEED_FILE} could not be read: ${safeReason(error)}`);
      }
      memory.seedFailedAt = deps.now();
      throw error;
    } finally {
      reading.delete(memory);
    }
  })();
  reading.set(memory, read);
  return read;
}

/** The read of the seed going on now, by the copy's memory. */
const reading = new WeakMap<object, Promise<InstallSeed | null>>();

type ProductionKey = "prodCluster" | "prodApiHost" | "prodWebHost";
const PRODUCTION: Record<ProductionKey, keyof InstallSeed["production"]> = {
  prodCluster: "cluster",
  prodApiHost: "apiHost",
  prodWebHost: "webHost",
};

/** The production view's values as the environment set them, before any came from the seed. */
const envProduction = new WeakMap<UiEnv, Partial<Record<ProductionKey, string>>>();

/**
 * Puts the production view's values in place for this call: each the environment sets stays,
 * each it leaves unset comes from the seed, if it has one. Reads the seed only while one is
 * unset. Never throws: without the bucket the values stay as they were.
 */
export async function applyProductionSeed(deps: Deps): Promise<void> {
  const ui = deps.env.ui;
  if (!envProduction.has(ui)) {
    envProduction.set(ui, { prodCluster: ui.prodCluster, prodApiHost: ui.prodApiHost, prodWebHost: ui.prodWebHost });
  }
  const fromEnv = envProduction.get(ui)!;
  const keys = Object.keys(PRODUCTION) as ProductionKey[];
  if (keys.every((key) => fromEnv[key] !== undefined)) return;
  // The bucket failed moments ago: the values stay as they were until it is tried again.
  const failedAt = deps.webMemory.seedFailedAt;
  if (failedAt !== undefined && deps.now() - failedAt < SEED_TTL_MS) return;
  let seed: InstallSeed | null;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((done) => {
      timer = setTimeout(() => done("late"), PRODUCTION_WAIT_MS);
    });
    // A slow bucket: this call goes on with the values as they were; the read lands for the next.
    const read = await Promise.race([installSeed(deps), late]).finally(() => clearTimeout(timer));
    if (read === "late") return;
    seed = read;
  } catch {
    // Noted by installSeed: the values stay as they were.
    return;
  }
  for (const key of keys) {
    const value = fromEnv[key] ?? seed?.production[PRODUCTION[key]] ?? undefined;
    if (value === undefined) delete ui[key];
    else ui[key] = value;
  }
}
