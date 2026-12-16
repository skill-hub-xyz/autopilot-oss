// @vitest-environment jsdom
import { totalsOf } from "@autopilot/core/screens";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { FindingDetail, FindingRow, FindingsData, SecurityRepo, SecurityReposData } from "../src/api/types";
import { FindingPage } from "../src/screens/security/FindingPage";
import { baseText, imageCountText } from "../src/screens/security/labels";
import { rowOf } from "../src/screens/security/parts";
import { SecurityPage } from "../src/screens/security/SecurityPage";
import { DAY, HOUR, NOW, ago, resetBrowser, serve, signedIn } from "./support";

/**
 * Security's base images on screen: a CVE in a base image reads as clearly as one in a
 * dependency, in the list and on its page, and Repositories says which images were read and
 * which could not be.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

const BASE_IMAGES = { key: "base-images", name: "Base images" };

function row(over: Partial<FindingRow> = {}): FindingRow {
  return {
    id: "4c8e2a71f0b9",
    kind: "image",
    severity: "high",
    state: "new",
    title: "Buffer overflow in glibc's loader through GLIBC_TUNABLES (Looney Tunables)",
    cve: "CVE-2023-4911",
    names: ["DEBIAN-CVE-2023-4911"],
    score: 7.8,
    exploited: true,
    package: { ecosystem: "Debian 12", name: "libc6", found: "2.36-9+deb12u1", fixed: "2.36-9+deb12u3" },
    repo: "example-org/backend",
    place: { path: "Dockerfile", line: 1, url: "https://example.com/backend/Dockerfile#L1" },
    sources: [BASE_IMAGES],
    firstSeenAt: ago(3 * DAY),
    lastSeenAt: ago(2 * HOUR),
    stateAt: ago(3 * DAY),
    ticket: null,
    pull: null,
    acceptedUntil: null,
    base: { image: "python:3.11-slim-bookworm", platform: "linux/amd64", digest: "5d2f8a61c0e4", pinned: true, latest: "a81c3e9f27b0", fix: "move-pin" },
    ...over,
  };
}

const GLIBC = row();
// Kept from before the rule changed: a CVE with no fix in its base is no longer listed, but one listed then still reads as it did.
const ZLIB = row({
  id: "9e3b7d05a2c6",
  severity: "critical",
  title: "Heap overflow in zlib's MiniZip through a long file name",
  cve: "CVE-2023-45853",
  names: ["DEBIAN-CVE-2023-45853"],
  score: 9.8,
  exploited: false,
  package: { ecosystem: "Debian 12", name: "zlib1g", found: "1:1.2.13.dfsg-1", fixed: null },
  repo: "example-org/edge-gateway",
  place: { path: "Dockerfile", line: 9, url: "https://example.com/edge-gateway/Dockerfile#L9" },
  base: { image: "debian:bookworm-slim", platform: "linux/arm64", digest: "c47e19a0b3d5", pinned: false, latest: null, fix: "none" },
});

// A CVE the distribution has fixed, though the base's newest build does not carry the fix yet.
const ICONV = row({
  id: "b6f1d3a80e27",
  severity: "high",
  title: "Out-of-bounds write in glibc's iconv when converting to ISO-2022-CN-EXT",
  cve: "CVE-2024-2961",
  names: ["DEBIAN-CVE-2024-2961"],
  score: 7.3,
  exploited: false,
  package: { ecosystem: "Debian 12", name: "libc6", found: "2.36-9+deb12u4", fixed: "2.36-9+deb12u6" },
  repo: "example-org/edge-gateway",
  place: { path: "Dockerfile", line: 9, url: "https://example.com/edge-gateway/Dockerfile#L9" },
  base: { image: "debian:bookworm-slim", platform: "linux/amd64", digest: "c47e19a0b3d5", pinned: false, latest: null, fix: "upgrade" },
});

function page(base: FindingRow, over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    ...base,
    generatedAt: ago(0),
    summary: "A flaw in a package of the base image.",
    why: null,
    vector: null,
    commit: "41d0a9e",
    evidence: [
      {
        place: base.place!,
        note: `${base.package!.name} ${base.package!.found} is inside it.`,
        lines: [{ n: base.place!.line!, text: `FROM ${base.base?.image ?? "scratch"}`, hit: true }],
      },
    ],
    fix: [{ text: "Move the pin to today's build.", command: `FROM ${base.base?.image ?? "scratch"}@sha256:${base.base?.latest ?? "0"}` }],
    reports: [{ source: BASE_IMAGES, ref: null, url: null, at: ago(3 * DAY) }],
    history: [{ at: ago(3 * DAY), kind: "found", text: "Found by Base images.", by: null, url: null }],
    decision: null,
    links: [],
    can: { ticket: true, start: true, accept: true, dismiss: true, reopen: false, whyNot: null },
    ...over,
  };
}

function repo(over: Partial<SecurityRepo> = {}): SecurityRepo {
  return {
    fullName: "example-org/edge-gateway",
    url: "https://example.com/edge-gateway",
    language: "Go",
    branch: "main",
    lastScan: { at: ago(2 * HOUR), commit: "a3391fd", ok: true, detail: null, looked: ["dependency", "image"], trigger: "schedule", by: null },
    scanning: null,
    nextScanAt: null,
    open: { kinds: { dependency: 0, code: 0, secret: 0, image: 1, workflow: 0 }, severities: { critical: 1, high: 0, medium: 0, low: 0, info: 0 } },
    ...over,
  };
}

function openSecurity(data: { findings?: FindingRow[]; repos?: SecurityRepo[] }, address = "/security") {
  signedIn();
  window.history.replaceState(null, "", address);
  const rows = data.findings ?? [];
  const findings: FindingsData = { generatedAt: ago(0), findings: rows, more: false, totals: totalsOf(rows), lastScanAt: ago(2 * HOUR), trend: [] };
  const repos: SecurityReposData = { generatedAt: ago(0), repos: data.repos ?? [], more: false, canScan: true, whyNot: null };
  serve({
    "GET /api/security/findings": { status: 200, body: findings },
    "GET /api/security/repositories": { status: 200, body: repos },
  });
  render(
    <ResourceProvider>
      <SecurityPage params={{}} />
    </ResourceProvider>,
  );
}

function openFinding(body: FindingDetail) {
  signedIn();
  window.history.replaceState(null, "", `/security/findings/${body.id}`);
  serve({ [`GET /api/security/findings/${body.id}`]: { status: 200, body } });
  render(
    <ResourceProvider>
      <FindingPage params={{ id: body.id }} />
    </ResourceProvider>,
  );
}

async function cells(name: string): Promise<string[][]> {
  await waitFor(() => expect(screen.getByRole("table", { name }).getAttribute("aria-busy")).toBeNull());
  return within(screen.getByRole("table", { name }))
    .getAllByRole("row")
    .slice(1)
    .map((one) => within(one).getAllByRole("cell").map((cell) => cell.textContent ?? ""));
}

describe("A CVE in a base image, in the list", () => {
  it("shows the package and its versions as for a dependency, the base it came in with, and No fix in this base yet where none does", async () => {
    openSecurity({ findings: [GLIBC, ZLIB] });
    // Known exploited goes first, whatever the severity.
    const [glibc, zlib] = await cells("Findings, most urgent first");
    expect(zlib?.[1]).toContain("Image · Heap overflow in zlib's MiniZip");
    expect(zlib?.[2]).toBe("zlib1g1:1.2.13.dfsg-1, no fix yetin debian:bookworm-slim, linux/arm64No fix in this base yet");
    expect(zlib?.[4]).toBe("Base images");
    expect(glibc?.[2]).toBe("libc62.36-9+deb12u1 → 2.36-9+deb12u3in python:3.11-slim-bookworm");
    expect(glibc?.[3]).toBe("backendDockerfile:1");
  });

  it("does not mark one a package upgrade fixes as having no fix", async () => {
    openSecurity({ findings: [ICONV] });
    const [iconv] = await cells("Findings, most urgent first");
    expect(iconv?.[2]).toBe("libc62.36-9+deb12u4 → 2.36-9+deb12u6in debian:bookworm-slim");
    expect(iconv?.[2]).not.toContain("No fix in this base yet");
  });

  it("is found by its base image's name", async () => {
    openSecurity({ findings: [GLIBC, ZLIB] }, "/security?q=bookworm");
    expect((await cells("Findings, most urgent first")).length).toBe(2);
    cleanup();
    openSecurity({ findings: [GLIBC, ZLIB] }, "/security?q=python");
    expect((await cells("Findings, most urgent first")).map((one) => one[1])).toEqual([expect.stringContaining("CVE-2023-4911")]);
  });

  it("keeps its base when the list takes in what its page answered", () => {
    expect(rowOf(page(GLIBC)).base).toEqual(GLIBC.base);
    const { base: _none, ...dependency } = GLIBC;
    expect("base" in rowOf(page(dependency as FindingRow))).toBe(false);
  });
});

describe("A CVE in a base image, on its page", () => {
  const region = (name: string) => screen.getByRole("region", { name });
  const fact = (term: string) => within(region("Details")).queryByText(term)?.nextElementSibling?.textContent;

  it("shows the base where a dependency's package is, the FROM line as evidence, and the new FROM line as the fix", async () => {
    openFinding(page(GLIBC));
    expect(await screen.findByRole("heading", { level: 1, name: GLIBC.title })).toBeTruthy();
    expect(screen.getByRole("banner").textContent).not.toContain("No fix in this base yet");
    expect(fact("Base image")).toBe("python:3.11-slim-bookworm");
    expect(fact("Platform")).toBe("linux/amd64");
    expect(fact("Build read")).toBe("5d2f8a61c0e4 · pinned in the Dockerfile");
    expect(fact("Today's build")).toBe("a81c3e9f27b0");
    expect(fact("Fix in this base")).toBe("Moving the pin to today's build fixes it");
    expect(fact("Package")).toBe("libc6 · Debian 12");
    expect(region("Where it stands").textContent).toContain(
      "Today's build of python:3.11-slim-bookworm no longer has it. Autopilot's fix moves the Dockerfile's pin to that build.",
    );
    const evidence = region("Evidence");
    expect(within(evidence).getByLabelText("Dockerfile:1, as it was scanned").querySelector("[data-hit]")?.textContent).toContain(
      "FROM python:3.11-slim-bookworm",
    );
    expect(within(region("How to fix it")).getByLabelText("Command").textContent).toBe("FROM python:3.11-slim-bookworm@sha256:a81c3e9f27b0");
  });

  it("says plainly when no newer build of its base fixes it, and what a person can do", async () => {
    openFinding(page(ZLIB, { fix: [{ text: "Move to a base whose zlib is 1.3 or later.", command: "FROM debian:trixie-slim" }] }));
    expect(await screen.findByRole("heading", { level: 1, name: ZLIB.title })).toBeTruthy();
    expect(screen.getByRole("banner").textContent).toContain("No fix in this base yet");
    expect(fact("Build read")).toBe("c47e19a0b3d5 · today's build of the tag, not pinned");
    expect(fact("Today's build")).toBeUndefined();
    expect(fact("Platform")).toBe("linux/arm64");
    expect(fact("Fix in this base")).toBe("No fix in this base yet");
    expect(fact("Fixed in")).toBe("No fixed version yet");
    expect(region("Where it stands").textContent).toContain("No newer build of debian:bookworm-slim fixes it yet. Accept the risk, or start a fix");
  });

  it("says that the distribution has fixed it and Autopilot's fix upgrades the package, when the base's newest build lacks the fix", async () => {
    openFinding(page(ICONV, { fix: [{ text: "Upgrade the package after the FROM.", command: "RUN apt-get install -y --only-upgrade libc6" }] }));
    expect(await screen.findByRole("heading", { level: 1, name: ICONV.title })).toBeTruthy();
    expect(screen.getByRole("banner").textContent).not.toContain("No fix in this base yet");
    expect(fact("Fix in this base")).toBe("Upgrading the package in the Dockerfile fixes it");
    expect(fact("Fixed in")).toBe("2.36-9+deb12u6");
    expect(region("Where it stands").textContent).toContain(
      "The distribution has fixed it in 2.36-9+deb12u6; the base's newest build does not have that yet. Autopilot's fix upgrades the package in the Dockerfile.",
    );
    expect(region("Where it stands").textContent).not.toContain("No newer build");
  });

  it("says nothing of a base once something has been done about it, and nothing of one for a dependency", async () => {
    openFinding(page(GLIBC, { state: "accepted", acceptedUntil: "2026-05-01" }));
    expect(await screen.findByRole("heading", { level: 1, name: GLIBC.title })).toBeTruthy();
    expect(region("Where it stands").textContent).not.toContain("Today's build");
    cleanup();
    const { base: _none, ...dependency } = GLIBC;
    openFinding(page({ ...(dependency as FindingRow), kind: "dependency" }, { fix: [] }));
    expect(await screen.findByRole("heading", { level: 1, name: GLIBC.title })).toBeTruthy();
    expect(fact("Base image")).toBeUndefined();
  });
});

describe("Base images in Repositories", () => {
  const seen = { platform: "linux/amd64", read: true, note: null, found: 0, counted: 0, ships: true, severe: 0, severeFixed: 0 };

  it("lists a repository's images: what each read one brought, a build stage as one, and why one could not be read", async () => {
    const images: SecurityRepo["images"] = [
      { ...seen, image: "golang:1.22-bookworm", places: ["Dockerfile:1"], ships: false, counted: 1_100, severe: 412, severeFixed: 9 },
      { ...seen, image: "debian:bookworm-slim", places: ["Dockerfile:9", "tools/Dockerfile:1"], found: 3, counted: 41, severe: 58, severeFixed: 3 },
      { ...seen, image: "alpine:3.20", places: ["jobs/Dockerfile:1"] },
      {
        image: "registry.example.com/platform/healthcheck:3",
        platform: "linux/amd64",
        places: ["Dockerfile:14"],
        read: false,
        note: "Needs a sign-in to its registry, so it was not read.",
        found: 0,
        counted: 0,
        ships: true,
        severe: 0,
        severeFixed: 0,
      },
      { ...seen, image: "nvidia/cuda:12.4.1-devel-ubuntu22.04", places: ["gpu/Dockerfile:1"], read: false, note: "Larger than 2 GB." },
    ];
    openSecurity({ repos: [repo({ images }), repo({ fullName: "example-org/web", url: "https://example.com/web" })] }, "/security?tab=repositories");
    await cells("Repositories and their scans");
    const list = screen.getByRole("list", { name: "Base images of example-org/edge-gateway" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "golang:1.22-bookwormDockerfile:1 · build stage, does not ship · 412 critical or high, 9 with a fix",
      "debian:bookworm-slimDockerfile:9, tools/Dockerfile:1 · 3 with a fix · 55 more have no fix yet",
      "alpine:3.20jobs/Dockerfile:1 · Nothing found",
      "registry.example.com/platform/healthcheck:3Dockerfile:14 · Needs a sign-in to its registry, so it was not read.",
      "nvidia/cuda:12.4.1-devel-ubuntu22.04gpu/Dockerfile:1 · Not read: Larger than 2 GB.",
    ]);
    // A repository with no image shows nothing new.
    expect(screen.queryByRole("list", { name: "Base images of example-org/web" })).toBeNull();
  });

  it("reads Scanned, green, with one plain line, when an image could not be read through nobody's failure", async () => {
    const note = "1 of 3 base images was not read: registry.example.com asks for a sign-in to read it, and no credential is given to scans.";
    openSecurity({ repos: [repo({ lastScan: { ...repo().lastScan!, ok: true, detail: note } })] }, "/security?tab=repositories");
    await cells("Repositories and their scans");
    expect(screen.getAllByText(/^Scanned /).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Failed /)).toBeNull();
    expect(screen.getAllByText(note).length).toBeGreaterThan(0);
  });
});

describe("Base images in words", () => {
  it("says what an image brought, and names a platform only when it is not the usual one", () => {
    const ships = (found: number, severe: number, severeFixed: number) => imageCountText({ ships: true, found, severe, severeFixed });
    const stage = (severe: number, severeFixed: number) => imageCountText({ ships: false, found: 0, severe, severeFixed });
    expect(ships(0, 0, 0)).toBe("Nothing found");
    expect(ships(14, 69, 14)).toBe("14 with a fix · 55 more have no fix yet");
    expect(ships(1, 2, 1)).toBe("1 with a fix · 1 more has no fix yet");
    expect(ships(2, 1, 1)).toBe("2 with a fix");
    expect(ships(0, 12, 0)).toBe("No fix yet for 12 critical or high");
    expect(ships(1_200, 3_400, 1_200)).toBe("1,200 with a fix · 2,200 more have no fix yet");
    expect(stage(705, 16)).toBe("build stage, does not ship · 705 critical or high, 16 with a fix");
    expect(stage(40, 0)).toBe("build stage, does not ship · 40 critical or high");
    expect(stage(0, 0)).toBe("build stage, does not ship · nothing critical or high");
    expect(baseText({ image: "node:22", platform: "linux/amd64" })).toBe("node:22");
    expect(baseText({ image: "node:22", platform: "linux/arm64" })).toBe("node:22, linux/arm64");
  });
});
