import { describe, expect, it } from "vitest";
import { BASE_IMAGES, UNREADABLE_NAME, pullBaseNotes, readImageRead, readImageUnlisted, readPullBases, readReportedFinding, upgradeStep, type ImageRead } from "../src/security";
import { mergeFindings } from "../src/security/node";

/** A CVE in a base image, as the worker reports it, with what the image says of the package. */
const imageFinding = (pkg: { name: string; ecosystem?: string; versions?: string[]; fixedIn?: string | null }, alsoAt: unknown[] = []) => ({
  kind: "image",
  severity: "high",
  title: "",
  detail: "",
  why: null,
  place: { path: "Dockerfile", line: 1, commit: null, note: "", lines: null },
  alsoAt,
  image: "debian:12-slim",
  base: { image: "debian:12-slim", platform: "linux/amd64", digest: `sha256:${"a".repeat(64)}`, pinned: false, latest: null, fix: "none" },
  vulnerability: {
    id: "CVE-2024-0001",
    cvss: [],
    exploited: null,
    package: { ecosystem: pkg.ecosystem ?? "Debian:12.5", name: pkg.name },
    versions: pkg.versions ?? ["2.36-9"],
    fixedIn: pkg.fixedIn ?? null,
  },
  rule: null,
  anchor: "",
  fix: null,
  source: { key: BASE_IMAGES, ref: "CVE-2024-0001", url: null },
});

describe("a base image's words, as the control function keeps them", () => {
  it("are held to safe characters: markdown, HTML and mentions become an unreadable name", () => {
    for (const name of ["[x](http://evil.example)", "<script>alert(1)</script>", "@someone", "a|b", "x*y*"]) {
      const read = readReportedFinding(imageFinding({ name }));
      if (typeof read === "string") throw new Error(read);
      expect(read.vulnerability!.package.name, name).toBe(UNREADABLE_NAME);
    }
    const read = readReportedFinding(imageFinding({ name: "libc6", ecosystem: "Debian <b>12</b>", versions: ["2.36", "<i>1</i>", "[v](https://x.example)"], fixedIn: "`2`" }));
    if (typeof read === "string") throw new Error(read);
    expect(read.vulnerability).toMatchObject({ package: { name: "libc6", ecosystem: "unknown" }, versions: ["2.36"], fixedIn: null });
    // Real names pass as they are.
    const real = readReportedFinding(imageFinding({ name: "@types/node", versions: ["1:2.36-9+deb12u3"], fixedIn: "2.36-9+deb12u4" }));
    if (typeof real === "string") throw new Error(real);
    expect(real.vulnerability).toMatchObject({ package: { name: "@types/node", ecosystem: "Debian:12.5" }, versions: ["1:2.36-9+deb12u3"], fixedIn: "2.36-9+deb12u4" });
  });

  it("make one finding of one CVE in one package of one base, with every FROM that names it", () => {
    const read = readReportedFinding(imageFinding({ name: "libc6" }, [{ path: "api/Dockerfile", line: 3, commit: null, note: "", lines: null }, { path: "worker/Dockerfile", line: 1, commit: null, note: "", lines: null }]));
    if (typeof read === "string") throw new Error(read);
    expect(read.alsoAt).toHaveLength(2);
    const { findings } = mergeFindings([], { repoId: 1, repo: "acme/shop", at: "2026-12-11T06:00:00.000Z", commit: "1".repeat(40), scan: "0123456789ab", speaksFor: [BASE_IMAGES], findings: [read] });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.places.map((one) => `${one.path}:${one.line}`)).toEqual(["Dockerfile:1", "api/Dockerfile:3", "worker/Dockerfile:1"]);
  });
});

describe("a check's base images, from the last scan", () => {
  const last = (change: Partial<ImageRead>): ImageRead => ({
    image: "debian:bookworm-slim",
    platform: "linux/amd64",
    places: [],
    read: true,
    note: "",
    digest: null,
    latest: null,
    found: 3,
    counted: 40,
    ships: true,
    severities: { critical: 1, high: 10, medium: 20, low: 12, info: 0 },
    severeFixed: 2,
    ...change,
  });

  it("says when a change moves a shipping stage onto a base with CVEs that have a fix, and nothing of build stages", () => {
    const bases = readPullBases([
      { image: "debian:bookworm-slim", platform: "linux/amd64", ships: true },
      { image: "golang:1.26-bookworm", platform: "linux/amd64", ships: false },
      { image: "alpine:3.21", platform: "linux/amd64", ships: true },
    ]);
    // debian was a build stage before: now it ships, with 3 CVEs that have a fix.
    const notes = pullBaseNotes(bases, [last({ ships: false }), last({ image: "golang:1.26-bookworm", ships: false, found: 0 })]);
    expect(notes).toEqual([
      "This change ships debian:bookworm-slim, which the last scan read with 3 CVEs that have a fix: an upgrade step in the Dockerfile, or a newer tag, removes them.",
      "This change ships alpine:3.21, which no scan has read yet: the repository's next scan reads it once this is merged.",
    ]);
    // A base that shipped already brings nothing new: its findings are open in the repository.
    expect(pullBaseNotes(bases.slice(0, 2), [last({})])).toEqual([]);
  });

  it("reads what a worker said of images, counted and named", () => {
    expect(readImageRead({ image: "debian:12", platform: "linux/amd64", read: true })).toMatchObject({ ships: true, severeFixed: 0, severities: { critical: 0 } });
    expect(readImageUnlisted([{ image: "debian:12", platform: "linux/amd64", cves: ["libc6 CVE-2024-0001", "bad", 3] }])).toEqual([{ image: "debian:12", platform: "linux/amd64", cves: ["libc6 CVE-2024-0001"] }]);
    expect(upgradeStep("Alpine:3.20.3", ["busybox", "musl"])).toBe("RUN apk upgrade --no-cache busybox musl");
    expect(upgradeStep("npm", ["lodash"])).toBeNull();
  });
});
