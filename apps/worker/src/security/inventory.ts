import { isRecord } from "@autopilot/core";
import { KEPT_LIMITS, MAX_INVENTORY_PACKAGES, cleanName, repoPath, type InventoryPackage } from "@autopilot/core/security";
import { listTreeFolder, treeLines } from "./tree-files";

/**
 * The packages a tree uses: what Trivy's SBOM lists from the manifests and lockfiles, and the
 * actions its GitHub Actions workflows use. Both are read as data; neither is ever run.
 */

/** OSV's name for each kind of package URL (purl) Trivy writes. One not here keeps its own name. */
const PURL_ECOSYSTEMS: Readonly<Record<string, string>> = {
  npm: "npm",
  pypi: "PyPI",
  golang: "Go",
  maven: "Maven",
  cargo: "crates.io",
  gem: "RubyGems",
  nuget: "NuGet",
  composer: "Packagist",
  pub: "Pub",
  hex: "Hex",
  swift: "SwiftURL",
  cocoapods: "CocoaPods",
  conan: "ConanCenter",
  bitnami: "Bitnami",
  julia: "Julia",
  hackage: "Hackage",
  cran: "CRAN",
  githubactions: "GitHub Actions",
  github: "GitHub Actions",
};

/** A distribution's packages: a tree has none, only an image has, and an image is not pulled. */
const OS_PURLS = new Set(["deb", "apk", "rpm", "alpm", "oci", "docker", "generic"]);

export interface Purl {
  type: string;
  namespace: string | null;
  name: string;
  version: string;
}

/** A package URL, as https://github.com/package-url/purl-spec writes it. Null when it is not one. */
export function readPurl(raw: string): Purl | null {
  const match = /^pkg:([a-zA-Z][a-zA-Z0-9.+-]*)\/([^?#@]+)@([^?#]+)(?:\?[^#]*)?(?:#.*)?$/.exec(raw.trim());
  if (!match) return null;
  try {
    const segments = match[2]!.split("/").filter((part) => part !== "").map(decodeURIComponent);
    const name = segments.pop();
    if (!name) return null;
    return {
      type: match[1]!.toLowerCase(),
      namespace: segments.length > 0 ? segments.join("/") : null,
      name,
      version: decodeURIComponent(match[3]!),
    };
  } catch {
    return null;
  }
}

/** A purl's package as OSV names it: its ecosystem, and its name in that ecosystem's spelling. */
export function packageOfPurl(purl: Purl): { ecosystem: string; name: string } | null {
  if (OS_PURLS.has(purl.type)) return null;
  const ecosystem = PURL_ECOSYSTEMS[purl.type] ?? purl.type;
  const name = purl.namespace === null ? purl.name : purl.type === "maven" ? `${purl.namespace}:${purl.name}` : `${purl.namespace}/${purl.name}`;
  return { ecosystem, name };
}

const propertyOf = (component: Record<string, unknown>, name: string): string | null => {
  if (!Array.isArray(component.properties)) return null;
  for (const one of component.properties) {
    if (isRecord(one) && one.name === name && typeof one.value === "string") return one.value;
  }
  return null;
};

export interface Listed {
  packages: InventoryPackage[];
  /** How many components could not be read as a package. */
  skipped: number;
}

/**
 * Whether a component names no version anywhere: not as its own field, not in its package URL.
 * Trivy lists a go.mod's own module among its packages so, and a module replaced by a folder of
 * the tree. There is no version to match, and nothing was misread.
 */
const versionless = (component: Record<string, unknown>): boolean => {
  const version = typeof component.version === "string" ? component.version.trim() : "";
  const purl = typeof component.purl === "string" ? component.purl.trim() : "";
  return version === "" && !purl.split(/[?#]/)[0]!.includes("@");
};

/**
 * The packages in Trivy's CycloneDX SBOM of a tree. Each library is listed under the manifest
 * or lockfile that holds it: the application component its dependency graph is reached from,
 * as Trivy writes it, or else the file Trivy names on the library itself. Null when the SBOM
 * cannot be read at all.
 */
export function packagesOfSbom(raw: unknown): Listed | null {
  if (!isRecord(raw) || raw.bomFormat !== "CycloneDX" || !Array.isArray(raw.components)) return null;
  const byRef = new Map<string, Record<string, unknown>>();
  const applications: Record<string, unknown>[] = [];
  for (const component of raw.components) {
    if (!isRecord(component)) continue;
    if (typeof component["bom-ref"] === "string") byRef.set(component["bom-ref"], component);
    if (component.type === "application") applications.push(component);
  }
  const edges = new Map<string, string[]>();
  for (const entry of Array.isArray(raw.dependencies) ? raw.dependencies : []) {
    if (isRecord(entry) && typeof entry.ref === "string") edges.set(entry.ref, Array.isArray(entry.dependsOn) ? entry.dependsOn.filter((ref): ref is string => typeof ref === "string") : []);
  }

  // Each library, with every file it is reached from.
  const filesOf = new Map<string, Set<string>>();
  for (const app of applications) {
    const file = typeof app.name === "string" ? repoPath(app.name, KEPT_LIMITS.path) : null;
    const ref = app["bom-ref"];
    if (file === null || typeof ref !== "string") continue;
    const seen = new Set<string>([ref]);
    const queue = [...(edges.get(ref) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (seen.has(next)) continue;
      seen.add(next);
      const files = filesOf.get(next) ?? new Set<string>();
      files.add(file);
      filesOf.set(next, files);
      queue.push(...(edges.get(next) ?? []));
    }
  }

  const packages: InventoryPackage[] = [];
  const kept = new Set<string>();
  let skipped = 0;
  for (const [ref, component] of byRef) {
    if (component.type !== "library" || versionless(component)) continue;
    const purl = typeof component.purl === "string" ? readPurl(component.purl) : null;
    const pack = purl ? packageOfPurl(purl) : null;
    if (purl && !pack) continue;
    const name = pack ? cleanName(pack.name, KEPT_LIMITS.packageName) : null;
    const version = purl ? cleanName(purl.version, KEPT_LIMITS.name) : null;
    const own = propertyOf(component, "aquasecurity:trivy:FilePath");
    const files = filesOf.get(ref) ?? new Set(own !== null ? [own] : []);
    const paths = [...files].map((file) => repoPath(file, KEPT_LIMITS.path)).filter((file): file is string => file !== null);
    if (!pack || name === null || version === null || paths.length === 0) {
      skipped += 1;
      continue;
    }
    for (const file of paths) {
      const key = `${pack.ecosystem}\n${name}\n${version}\n${file}`;
      if (kept.has(key)) continue;
      kept.add(key);
      packages.push({ ecosystem: pack.ecosystem, name, version, path: file, direct: null, image: null });
    }
  }
  return { packages, skipped };
}

/** A full version, as a release of an action is tagged: v1.2.3 or 1.2.3. A major tag alone moves. */
const FULL_VERSION = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/;
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The actions a workflow uses, at the release each is pinned to: `owner/repo@v1.2.3`, or a
 * commit with its release in the comment after it (`@<sha> # v1.2.3`), as tools that pin
 * actions write it. An action at a branch, a major tag or a bare commit names no release, and
 * is not listed: OSV's records are of releases. Local actions and Docker images are not packages.
 */
export function actionsOfWorkflow(file: string, lines: readonly string[]): InventoryPackage[] {
  const found: InventoryPackage[] = [];
  for (const line of lines) {
    const match = /^\s*(?:-\s+)?uses\s*:\s*["']?([^\s"'#]+)["']?\s*(?:#\s*(\S+))?/.exec(line);
    if (!match) continue;
    const target = match[1]!;
    if (target.startsWith("./") || target.startsWith("docker://")) continue;
    const at = target.lastIndexOf("@");
    if (at <= 0) continue;
    const [owner, repo] = target.slice(0, at).split("/");
    const ref = target.slice(at + 1);
    if (!owner || !repo) continue;
    const release = FULL_VERSION.exec(ref)?.[1] ?? (COMMIT.test(ref) ? FULL_VERSION.exec(match[2] ?? "")?.[1] : undefined);
    const name = cleanName(`${owner}/${repo}`, KEPT_LIMITS.packageName);
    if (release === undefined || name === null) continue;
    found.push({ ecosystem: "GitHub Actions", name, version: release, path: file, direct: true, image: null });
  }
  return found;
}

/** The workflows of a tree, as GitHub reads them: the YAML files in .github/workflows. */
export async function workflowFiles(tree: string): Promise<string[]> {
  return (await listTreeFolder(tree, ".github/workflows")).filter((file) => /\.ya?ml$/i.test(file));
}

/** Every action the tree's workflows use, at the release each is pinned to. */
export async function actionsOfTree(tree: string): Promise<InventoryPackage[]> {
  const found: InventoryPackage[] = [];
  for (const file of await workflowFiles(tree)) {
    const lines = await treeLines(tree, file, 1_000_000);
    if (lines !== null) found.push(...actionsOfWorkflow(file, lines));
  }
  return found;
}

/** At most this many packages are kept, as the inventory's reader takes them. */
export const capPackages = (packages: InventoryPackage[]): InventoryPackage[] => packages.slice(0, MAX_INVENTORY_PACKAGES);
