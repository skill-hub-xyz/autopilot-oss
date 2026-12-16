import { Registry, RegistryRefused, type RegistryFetch } from "./registry";

/**
 * Trivy's vulnerability database for distributions' packages, as Aqua Security publishes it: an
 * OCI artifact whose one layer is a tar.gz of trivy.db and metadata.json, the very file Trivy
 * unpacks into its cache. The gathering task downloads it here, with no credential, and keeps it
 * as one piece of the data (TRIVY_DB_PIECE); a scan unpacks it and Trivy reads it offline.
 *
 * Where from, in Trivy's own order (its configuration/db.md for 0.77): Google's mirror of
 * Docker Hub, then GitHub's registry. Schema 2 is the database's version that Trivy 0.77 reads.
 */
export const TRIVY_DB_SOURCES = [
  { registry: "mirror.gcr.io", repository: "aquasec/trivy-db" },
  { registry: "ghcr.io", repository: "aquasecurity/trivy-db" },
] as const;
export const TRIVY_DB_TAG = "2";
export const TRIVY_DB_LAYER = "application/vnd.aquasec.trivy.db.layer.v1.tar+gzip";
/** The most the database may weigh, compressed: it is about 80 MB today. */
export const MAX_TRIVY_DB_BYTES = 2_000_000_000;

/** Downloads the database's tar.gz into `file`. Throws, saying why, when no source gives it. */
export async function downloadTrivyDb(fetcher: RegistryFetch, file: string, timeoutMs: number): Promise<{ from: string }> {
  const reasons: string[] = [];
  for (const source of TRIVY_DB_SOURCES) {
    const until = Date.now() + timeoutMs;
    const registry = new Registry(source, fetcher, () => AbortSignal.timeout(Math.max(1_000, until - Date.now())));
    try {
      const manifest = await registry.manifest(TRIVY_DB_TAG);
      const parsed = JSON.parse(manifest.bytes.toString("utf8")) as { layers?: { mediaType?: unknown; digest?: unknown; size?: unknown }[] };
      const layer = (parsed.layers ?? []).find((one) => one.mediaType === TRIVY_DB_LAYER);
      if (!layer || typeof layer.digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(layer.digest) || typeof layer.size !== "number") {
        throw new RegistryRefused("its manifest names no database", "unusable");
      }
      if (layer.size <= 0 || layer.size > MAX_TRIVY_DB_BYTES) throw new RegistryRefused("the database is not a size it may be", "unusable");
      await registry.blob({ digest: layer.digest, size: layer.size, mediaType: TRIVY_DB_LAYER }, file);
      return { from: `${source.registry}/${source.repository}:${TRIVY_DB_TAG}` };
    } catch (error) {
      reasons.push(`${source.registry}: ${error instanceof Error ? error.message : "it failed"}`);
    }
  }
  throw new Error(`Trivy's database could not be downloaded (${reasons.join("; ")}).`);
}
