/**
 * The scanners in the worker's image, as the runner starts them. Each version here is the one
 * the Dockerfile pins (ARG <NAME>_VERSION), with the download's SHA-256 beside it there: a test
 * reads the Dockerfile and checks that every scanner in sources.ts is pinned, and pinned to this.
 *
 * What keeps each offline by its own switches, beside the launcher that refuses every scanner a
 * network socket where the machine takes its filter (cutOff in scanner.ts):
 * - Gitleaks reads files and nothing else; it has no network code to switch off.
 * - Trivy: no database, Java index, VEX or check bundle is fetched (--skip-*-update), no API is
 *   asked about a dependency (--offline-scan), no version notice and no telemetry. Its listing
 *   of packages is an SBOM, which needs no vulnerability database at all.
 * - Opengrep: rules only from the folder baked into the image (never --config auto, which asks
 *   a registry). It has no metrics and no version check to turn off (2.1.0's Scan_CLI.ml), so
 *   it is given no switch for them: one it does not know ends it with exit status 2.
 * - zizmor: --offline, which turns off every audit and fetch that needs the network.
 */

export interface ScannerPin {
  /** Its key as a source (sources.ts). */
  key: "gitleaks" | "trivy" | "opengrep" | "zizmor";
  /** The release the image holds, as the Dockerfile's ARG writes it. */
  version: string;
  /** The program's name on PATH. */
  command: string;
  /** The Dockerfile's ARG that pins it. */
  arg: string;
}

export const SCANNER_PINS: readonly ScannerPin[] = [
  { key: "gitleaks", version: "8.30.1", command: "gitleaks", arg: "GITLEAKS_VERSION" },
  { key: "trivy", version: "0.77.0", command: "trivy", arg: "TRIVY_VERSION" },
  { key: "opengrep", version: "2.1.0", command: "opengrep", arg: "OPENGREP_VERSION" },
  { key: "zizmor", version: "1.33.1", command: "zizmor", arg: "ZIZMOR_VERSION" },
];

export const pinOf = (key: ScannerPin["key"]): ScannerPin => SCANNER_PINS.find((pin) => pin.key === key)!;

/** Opengrep's rules, baked into the image (see the Dockerfile): read from here and nowhere else. */
export const OPENGREP_RULES = "/opt/autopilot/scanners/opengrep-rules";

/** Trivy's switches that keep `trivy fs` from fetching anything (its reference for 0.77 lists each). */
export const TRIVY_FS_OFFLINE = [
  "--skip-db-update",
  "--skip-java-db-update",
  "--skip-check-update",
  "--skip-vex-repo-update",
  "--offline-scan",
  "--skip-version-check",
  "--disable-telemetry",
  "--no-progress",
  "--quiet",
] as const;

/** The same for `trivy config`, which takes fewer: it has no database to skip. */
export const TRIVY_CONFIG_OFFLINE = ["--skip-check-update", "--skip-version-check", "--disable-telemetry", "--quiet"] as const;

/** The report files each scanner writes in the scanners' own folder. */
export const OUT_FILES = {
  gitleaks: "gitleaks.json",
  trivySbom: "trivy-sbom.json",
  trivyConfig: "trivy-config.json",
  opengrep: "opengrep.json",
  zizmor: "zizmor.sarif",
} as const;

/** The most of a scanner's report the runner reads. */
export const OUT_MAX_BYTES = 64_000_000;
