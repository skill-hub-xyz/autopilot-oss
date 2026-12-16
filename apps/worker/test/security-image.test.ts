import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SECURITY_SOURCES } from "@autopilot/core/security";
import { OPENGREP_RULES, SCANNER_PINS } from "../src/security/scanners";

/**
 * The scanners in the worker's image, as the Dockerfile pins them. Every scanner Settings lists
 * (sources.ts) must be in the image, pinned by its exact version and the SHA-256 of its download,
 * and started by the runner at that version: nothing is listed that the image does not run.
 */

const dockerfile = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "Dockerfile"), "utf8");
/** Its instructions, with each continued line joined to the one before. */
const joined = dockerfile.replace(/\s*\\\n\s*/g, " ");

/** The platforms the image is built for, by their TARGETARCH, as the release builds them. */
const PLATFORMS = ["amd64", "arm64"] as const;
/** One build stage's instructions, from its FROM to the next. */
function stage(name: string): string {
  const from = joined.search(new RegExp(`^FROM \\S+ AS ${name}$`, "m"));
  expect(from, `no stage ${name}`).toBeGreaterThanOrEqual(0);
  const next = joined.slice(from + 1).search(/^FROM /m);
  return next < 0 ? joined.slice(from) : joined.slice(from, from + 1 + next);
}
/** Every download of a stage that is checked by its SHA-256: [sha, url, where]. */
const checkedAdds = (text: string) =>
  [...text.matchAll(/^ADD --checksum=sha256:([0-9a-f]+) (https:\/\/github\.com\/\S+) (\S+)$/gm)].map(([, sha, url, to]) => ({ sha: sha!, url: url!, to: to! }));

describe("the scanners in the worker's image", () => {
  // The base images are read with the same Trivy: they have no program of their own.
  const scanners = SECURITY_SOURCES.filter((source) => source.sort === "scanner" && source.key !== "base-images");

  it("lists the scanners the runner knows, and no other", () => {
    expect(scanners.map((source) => source.key).sort()).toEqual(SCANNER_PINS.map((pin) => pin.key).sort());
  });

  it.each(scanners.map((source) => source.key))("%s is pinned by an exact version and, for each platform, the SHA-256 of its download", (key) => {
    const pin = SCANNER_PINS.find((one) => one.key === key)!;
    // The version, as an ARG of its own, the same as the runner's.
    const arg = new RegExp(`^ARG ${pin.arg}=(\\S+)$`, "m").exec(dockerfile)?.[1];
    expect(arg).toBe(pin.version);
    expect(pin.version).toMatch(/^\d+\.\d+\.\d+$/);
    // One download of it in each platform's stage, of that very version, checked against a
    // SHA-256 written out in full, to the same place: each platform its own file.
    const downloads = PLATFORMS.map((platform) => {
      const adds = checkedAdds(stage(`scanners-${platform}`)).filter((add) => add.url.includes(`/${pin.command}/releases/download/`));
      expect(adds, `${pin.command} for ${platform}`).toHaveLength(1);
      const [add] = adds;
      expect(add!.sha).toMatch(/^[0-9a-f]{64}$/);
      expect(add!.url).toContain(`/releases/download/v${pin.version}/`);
      expect(add!.url).toMatch(platform === "amd64" ? /x86|x64|64bit/i : /arm64|aarch64/i);
      return add!;
    });
    expect(new Set(downloads.map((add) => add.to)).size).toBe(1);
    expect(new Set(downloads.map((add) => add.sha)).size).toBe(PLATFORMS.length);
    expect(new Set(downloads.map((add) => add.url)).size).toBe(PLATFORMS.length);
    // Where the checksums were read, beside them.
    expect(dockerfile).toContain(`/releases/tag/v${pin.version}`);
    // Installed, and checked to start at that version when the image is built.
    expect(joined).toContain(`/usr/local/bin/${pin.command}`);
    expect(joined).toMatch(new RegExp(`${pin.command} (?:--)?version \\| grep -F "[^"]*\\$\\{${pin.arg}\\}"`));
  });

  it("fetches only the platform's own downloads, and every scanner the image installs", () => {
    // The image takes the stage of the platform it is built for, and no other.
    expect(joined).toMatch(/^FROM scanners-\$\{TARGETARCH\} AS scanners$/m);
    expect(joined).toMatch(/^COPY --from=scanners \/scanners\/ \/tmp\/scanners\/$/m);
    // Each platform's stage holds the scanners' downloads and nothing else.
    for (const platform of PLATFORMS) {
      expect(stage(`scanners-${platform}`)).toMatch(new RegExp(`^FROM scratch AS scanners-${platform}$`, "m"));
      expect(checkedAdds(stage(`scanners-${platform}`)).map((add) => add.to).sort()).toEqual(
        ["/scanners/gitleaks.tar.gz", "/scanners/opengrep", "/scanners/trivy.tar.gz", "/scanners/zizmor.tar.gz"],
      );
    }
    // Nothing in the image is downloaded for one platform only.
    expect(dockerfile).not.toMatch(/^\s*FROM --platform=linux\//m);
  });

  it("pins no Trivy the project's advisory names as malicious", () => {
    const trivy = SCANNER_PINS.find((pin) => pin.key === "trivy")!;
    expect(["0.69.4", "0.69.5", "0.69.6"]).not.toContain(trivy.version);
    expect(dockerfile).toContain("GHSA-69fq-xp46-6x23");
  });

  it("takes Opengrep's rules from one commit, into the folder the runner reads them from", () => {
    expect(joined).toMatch(/^ADD --keep-git-dir=false https:\/\/github\.com\/opengrep\/opengrep-rules\.git#[0-9a-f]{40} \S+$/m);
    expect(joined).toContain(OPENGREP_RULES);
    expect(joined).not.toMatch(/semgrep\/semgrep-rules/);
  });

  it("downloads nothing else unchecked: every ADD from the web has a checksum or a commit", () => {
    for (const add of joined.matchAll(/^ADD (.*https:\/\/\S+.*)$/gm)) {
      expect(add[1]).toMatch(/--checksum=sha256:[0-9a-f]{64}|\.git#[0-9a-f]{40}/);
    }
  });
});

describe("the launcher that cuts the scanners off from the network", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const LAUNCHER = "/opt/autopilot/bin/no-network";

  it("is built from its source in the image, with every warning an error, and named to the runner", () => {
    // The image's build context lets the source in: everything else is left out.
    const ignore = readFileSync(path.join(here, "..", "..", "..", ".dockerignore"), "utf8").split("\n");
    expect(ignore).toContain("!apps/worker/no-network.c");
    expect(joined).toMatch(/^COPY apps\/worker\/no-network\.c \S+$/m);
    expect(joined).toContain(`gcc -O2 -Wall -Wextra -Werror -o ${LAUNCHER} `);
    expect(joined).toContain(`AUTOPILOT_SCANNER_NO_NETWORK=${LAUNCHER}`);
  });

  it("refuses every socket but a Unix one, io_uring, and the 32-bit and x32 ways in", () => {
    const source = readFileSync(path.join(here, "..", "no-network.c"), "utf8");
    expect(source).toContain("PR_SET_NO_NEW_PRIVS");
    // The same filter on both platforms the image is built for: only the machine's own 64-bit calls.
    expect(source).toMatch(/#if defined\(__x86_64__\)\s+#define NATIVE_ARCH AUDIT_ARCH_X86_64\s+#elif defined\(__aarch64__\)\s+#define NATIVE_ARCH AUDIT_ARCH_AARCH64\s+#else\s+#error/);
    expect(source).toMatch(/BPF_JUMP\(BPF_JMP \| BPF_JEQ \| BPF_K, NATIVE_ARCH, 1, 0\)/);
    expect(source).toContain("__ORDER_LITTLE_ENDIAN__");
    expect(source).toContain("__NR_io_uring_setup");
    expect(source).toContain("__NR_socket");
    expect(source).toMatch(/BPF_JUMP\(BPF_JMP \| BPF_JEQ \| BPF_K, AF_UNIX, 0, 1\)/);
    expect(source).toMatch(/SECCOMP_RET_ERRNO \| \(EACCES & SECCOMP_RET_DATA\)/);
    // A filter of fourteen steps, as the comments number them: a jump that skips one more or less would allow what it should not.
    expect(source.match(/\b(?:BPF_STMT|BPF_JUMP)\(/g)).toHaveLength(14);
  });
});
