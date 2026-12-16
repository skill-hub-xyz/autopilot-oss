import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { saveBody } from "../data-files";
import type { ImageRef } from "./from";
import { NotPublic, publicFetch, publicUrl, readBounded, type RegistryFetch } from "./public-fetch";

export type { RegistryFetch } from "./public-fetch";

/**
 * A registry, asked by the runner without a credential: an image's digest, its manifest, and its
 * blobs, as the OCI distribution API gives them. The runner downloads; a scanner never touches
 * the network, and reads the image from the disk (layout.ts' folder, Trivy's --input).
 *
 * What a registry may answer, and what is said of it:
 * - 401 or 403 even with the anonymous token it hands out: it asks for a sign-in. No credential
 *   is ever given, so the image is not read.
 * - 429: its limit for pulls without a sign-in is reached (Docker Hub: about 100 in six hours
 *   from one address). Not tried again inside the scan: the next scan tries.
 * - Anything else that is not an answer: it could not be reached.
 */

/** How the runner asks a registry: only public addresses, never following a redirect by itself (public-fetch.ts). */
export const defaultRegistryFetch: RegistryFetch = publicFetch;

/** Said when a registry, its token service or a redirect is not on the public internet. Never more than this. */
export const NOT_PUBLIC = "its registry is not a public address, or sent the request to one that is not.";
/** The most a token service's answer may weigh. */
export const MAX_TOKEN_BYTES = 64_000;
/** The most redirects one download follows. */
export const MAX_REDIRECTS = 5;
/** Why an image could not be read from its registry, in words a person can act on. */
export class RegistryRefused extends Error {
  constructor(
    message: string,
    readonly why: "sign-in" | "limit" | "missing" | "unreachable" | "platform" | "unusable" | "private",
  ) {
    super(message);
  }
}

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];
const INDEX_TYPES = new Set(MANIFEST_TYPES.slice(0, 2));
const MAX_MANIFEST_BYTES = 4_000_000;

/** The registry's address for the API: Docker Hub's is not its name. */
export const apiHost = (registry: string): string => (registry === "docker.io" ? "registry-1.docker.io" : registry);

/** One layer or the config of an image. */
export interface Blob {
  digest: string;
  size: number;
  mediaType: string;
}

/** An image for one platform, as its registry describes it. */
export interface ResolvedImage {
  /** What a FROM pins to name this build: the digest of what the tag points at (an index when the image is multi-platform). */
  pinDigest: string;
  /** The platform's own image: what is listed, and what its list is kept by. */
  digest: string;
  manifest: Buffer;
  mediaType: string;
  config: Blob;
  layers: Blob[];
  /** The layers' and config's sizes together, as the registry says them: what a download weighs. */
  bytes: number;
}

const sha256 = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Asks one registry, with the anonymous token it hands out when it wants one. */
export class Registry {
  private token: string | null = null;

  constructor(
    private readonly ref: Pick<ImageRef, "registry" | "repository">,
    private readonly fetcher: RegistryFetch,
    private readonly deadline: () => AbortSignal,
  ) {}

  private url(kind: "manifests" | "blobs", name: string): string {
    return `https://${apiHost(this.ref.registry)}/v2/${this.ref.repository}/${kind}/${name}`;
  }

  /** A GET, with the token when there is one, and the anonymous token fetched once on a 401 that asks for it. */
  private async get(url: string, accept: string | null, method: "GET" | "HEAD" = "GET"): Promise<Response> {
    // The token is only ever sent to the registry's own host: get() is only given its addresses.
    const headers = (): Record<string, string> => ({ ...(accept ? { accept } : {}), ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) });
    let answer = await this.ask(url, headers(), method);
    if (answer.status === 401 && this.token === null) {
      const challenge = answer.headers.get("www-authenticate") ?? "";
      await answer.body?.cancel().catch(() => undefined);
      this.token = await this.anonymousToken(challenge);
      answer = await this.ask(url, headers(), method);
    }
    if (answer.status === 401 || answer.status === 403) {
      await answer.body?.cancel().catch(() => undefined);
      throw new RegistryRefused(`${this.ref.registry} asks for a sign-in to read it, and no credential is given to scans.`, "sign-in");
    }
    if (answer.status === 429) {
      await answer.body?.cancel().catch(() => undefined);
      throw new RegistryRefused(`${this.ref.registry} refused: its limit for downloads without a sign-in is reached for now. The next scan tries again.`, "limit");
    }
    return answer;
  }

  /** Every request of the reader goes through here: https on 443 to a DNS name, and only to public addresses. */
  private async ask(url: string, headers: Record<string, string>, method: "GET" | "HEAD" = "GET"): Promise<Response> {
    if (publicUrl(url) === null) throw new RegistryRefused(NOT_PUBLIC, "private");
    try {
      return await this.fetcher(url, { headers, signal: this.deadline(), method });
    } catch (error) {
      if (error instanceof NotPublic || (error as { code?: unknown } | null)?.code === "AUTOPILOT_NOT_PUBLIC") throw new RegistryRefused(NOT_PUBLIC, "private");
      throw new RegistryRefused(`${this.ref.registry} could not be reached.`, "unreachable");
    }
  }

  /** The token a registry hands to anybody, as its 401 says where to get it. Null when it names none. */
  private async anonymousToken(challenge: string): Promise<string> {
    const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1]!.toLowerCase(), match[2]!]));
    if (!/^bearer\s/i.test(challenge) || typeof params.realm !== "string" || !params.realm.startsWith("https://")) {
      throw new RegistryRefused(`${this.ref.registry} asks for a sign-in to read it, and no credential is given to scans.`, "sign-in");
    }
    const realm = new URL(params.realm);
    if (params.service) realm.searchParams.set("service", params.service);
    realm.searchParams.set("scope", params.scope ?? `repository:${this.ref.repository}:pull`);
    const answer = await this.ask(realm.toString(), {});
    if (answer.status === 429) throw new RegistryRefused(`${this.ref.registry} refused: its limit for downloads without a sign-in is reached for now. The next scan tries again.`, "limit");
    if (!answer.ok) {
      await answer.body?.cancel().catch(() => undefined);
      throw new RegistryRefused(`${this.ref.registry} asks for a sign-in to read it, and no credential is given to scans.`, "sign-in");
    }
    const raw = await readBounded(answer, MAX_TOKEN_BYTES).catch(() => null);
    let body: { token?: unknown; access_token?: unknown } | null;
    try {
      body = raw === null ? null : (JSON.parse(raw.toString("utf8")) as { token?: unknown; access_token?: unknown });
    } catch {
      body = null;
    }
    const token = body?.token ?? body?.access_token;
    if (typeof token !== "string" || token === "") throw new RegistryRefused(`${this.ref.registry} gave no token to read it.`, "sign-in");
    return token;
  }

  /**
   * The digest a tag points at, by a HEAD request: Docker Hub does not count those against its
   * limit, and a build already listed is then never asked for again. Null when the registry does
   * not say it (a GET is needed then).
   *
   * The digest is the registry's word, not hashed from any bytes, and it picks the kept list the
   * image is matched by. A registry that names a clean build here and serves another to pulls would
   * have Security report the clean one. So it is asked of Docker Hub only (the "docker.io" the
   * image's name is normalised to), the one registry this HEAD exists for; every other registry's
   * tag is resolved by manifest(), whose digest is computed from the bytes sent.
   */
  async head(tag: string): Promise<string | null> {
    const answer = await this.get(this.url("manifests", tag), MANIFEST_TYPES.join(", "), "HEAD");
    await answer.body?.cancel().catch(() => undefined);
    if (answer.status === 404) throw new RegistryRefused(`${this.ref.registry} has no image of that name and tag.`, "missing");
    if (!answer.ok) return null;
    const digest = answer.headers.get("docker-content-digest")?.trim() ?? "";
    return /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
  }

  /** A manifest by tag or digest, its bytes as they were sent and checked against the digest asked for. */
  async manifest(reference: string): Promise<{ bytes: Buffer; mediaType: string; digest: string }> {
    const answer = await this.get(this.url("manifests", reference), MANIFEST_TYPES.join(", "));
    if (answer.status === 404) throw new RegistryRefused(`${this.ref.registry} has no image of that name and tag.`, "missing");
    if (!answer.ok) throw new RegistryRefused(`${this.ref.registry} answered ${answer.status} for the image.`, "unreachable");
    const bytes = await readBounded(answer, MAX_MANIFEST_BYTES).catch(() => {
      throw new RegistryRefused(`${this.ref.registry} could not be reached.`, "unreachable");
    });
    if (bytes === null) throw new RegistryRefused("The image's manifest is larger than is read.", "unusable");
    const digest = sha256(bytes);
    if (reference.startsWith("sha256:") && reference !== digest) throw new RegistryRefused("The registry sent another manifest than the one asked for.", "unusable");
    const said = answer.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    let mediaType = said;
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as { mediaType?: unknown; manifests?: unknown };
      if (typeof parsed.mediaType === "string") mediaType = parsed.mediaType;
      else if (Array.isArray(parsed.manifests)) mediaType = MANIFEST_TYPES[0]!;
    } catch {
      throw new RegistryRefused("The image's manifest cannot be read.", "unusable");
    }
    return { bytes, mediaType, digest };
  }

  /**
   * The image for one platform: by its tag, or by the digest a FROM pins. The digest a pin names
   * is the top one (an index for a multi-platform image); the platform's own manifest under it is
   * what is downloaded and listed.
   */
  async resolve(reference: string, platform: string): Promise<ResolvedImage> {
    const top = await this.manifest(reference);
    let image = top;
    if (INDEX_TYPES.has(top.mediaType)) {
      const index = JSON.parse(top.bytes.toString("utf8")) as { manifests?: { digest?: unknown; platform?: { os?: unknown; architecture?: unknown; variant?: unknown } }[] };
      const [os, arch, variant] = platform.split("/");
      const entry = (index.manifests ?? []).find(
        (one) =>
          typeof one.digest === "string" &&
          one.platform?.os === os &&
          one.platform?.architecture === arch &&
          (variant === undefined || one.platform?.variant === variant),
      );
      if (!entry) throw new RegistryRefused(`The image has no build for ${platform}.`, "platform");
      image = await this.manifest(entry.digest as string);
      if (INDEX_TYPES.has(image.mediaType)) throw new RegistryRefused("The image's manifest cannot be read.", "unusable");
    }
    const parsed = JSON.parse(image.bytes.toString("utf8")) as { config?: Partial<Blob>; layers?: Partial<Blob>[] };
    const blobOf = (raw: Partial<Blob> | undefined): Blob | null =>
      raw && typeof raw.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(raw.digest) && typeof raw.size === "number" && raw.size >= 0
        ? { digest: raw.digest, size: raw.size, mediaType: typeof raw.mediaType === "string" ? raw.mediaType : "" }
        : null;
    const config = blobOf(parsed.config);
    const layers = (parsed.layers ?? []).map(blobOf);
    if (config === null || layers.some((one) => one === null)) throw new RegistryRefused("The image's manifest cannot be read.", "unusable");
    const kept = layers as Blob[];
    return {
      pinDigest: top.digest,
      digest: image.digest,
      manifest: image.bytes,
      mediaType: image.mediaType,
      config,
      layers: kept,
      bytes: config.size + kept.reduce((sum, one) => sum + one.size, 0),
    };
  }

  /** One blob into a file, checked against its digest and size. A redirect is followed without the token. */
  async blob(blob: Blob, file: string): Promise<void> {
    let answer = await this.get(this.url("blobs", blob.digest), null);
    for (let hops = 0; answer.status >= 300 && answer.status < 400; hops++) {
      const location = answer.headers.get("location");
      await answer.body?.cancel().catch(() => undefined);
      if (!location || hops >= MAX_REDIRECTS) throw new RegistryRefused("The registry sent the download nowhere.", "unreachable");
      let next: URL;
      try {
        next = new URL(location, this.url("blobs", blob.digest));
      } catch {
        throw new RegistryRefused("The registry sent the download nowhere.", "unreachable");
      }
      // The token is the registry's: a storage service it sends the download to is not given it.
      answer = await this.ask(next.toString(), {});
    }
    if (!answer.ok || !answer.body) throw new RegistryRefused(`${this.ref.registry} answered ${answer.status} for a layer of the image.`, "unreachable");
    const got = await saveBody(answer.body, file, blob.size);
    if (got.bytes !== blob.size || `sha256:${got.sha256}` !== blob.digest) {
      await rm(file, { force: true });
      throw new RegistryRefused("A layer of the image is not the one its manifest names.", "unusable");
    }
  }
}

/**
 * Downloads an image into an OCI image layout folder, which Trivy reads with --input and no
 * network: oci-layout, index.json naming the manifest, and every blob under blobs/sha256/.
 */
export async function downloadLayout(registry: Registry, image: ResolvedImage, dir: string): Promise<void> {
  const blobs = path.join(dir, "blobs", "sha256");
  await mkdir(blobs, { recursive: true, mode: 0o755 });
  await writeFile(path.join(dir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }), { mode: 0o644 });
  await writeFile(path.join(blobs, image.digest.slice("sha256:".length)), image.manifest, { mode: 0o644 });
  for (const blob of [image.config, ...image.layers]) {
    const file = path.join(blobs, blob.digest.slice("sha256:".length));
    await registry.blob(blob, file);
  }
  const index = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [{ mediaType: image.mediaType, digest: image.digest, size: image.manifest.length }],
  };
  await writeFile(path.join(dir, "index.json"), JSON.stringify(index), { mode: 0o644 });
}
