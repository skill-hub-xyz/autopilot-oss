import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isSecurityReposData, isSecuritySettingsData, signSession, type AdvisoriesClaims, type ScanClaims, type SessionClaims } from "@autopilot/core";
import {
  BASE_IMAGES,
  OSV,
  SECURITY_KEYS,
  TRIVY_DB,
  TRIVY_DB_PIECE,
  UPLOAD_NAMES,
  imageListKey,
  readImagesAnswer,
  readReportedFinding,
  readScanReport,
  readSummaryDoc,
  type DataManifest,
  type FindingsDoc,
  type KeptFinding,
  type ReportedFinding,
  type SeenRepository,
  type SummaryDoc,
} from "@autopilot/core/security";
import type { MergePass } from "@autopilot/core/security/node";
import type { Deps } from "../src/ports";
import { handleAdvisoriesTask } from "../src/tasks/advisories";
import { IMAGE_LIST_SECONDS, handleScanTask } from "../src/tasks/scan";
import { applyPass } from "../src/web/security/apply";
import { severalText, ticketText } from "../src/web/security/ticket-text";
import { NOW, RUN_KEY, http, httpEvent, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The control function's side of the base images (packages/core/src/security/images.ts): the
 * list of what is inside an image, kept by its digest; the scan's ask for the lists that are
 * kept; the images a scan came to, kept on the repository; Trivy's database as one piece of the
 * data; and the ticket for a base image's CVEs.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, { origin: ORIGIN, authorization: `Bearer ${session()}`, ...(body ? { "content-type": "application/json" } : {}) });
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const COMMIT_1 = "1".repeat(40);
const AT = new Date(NOW).toISOString();
const RUN = "0123456789ab";
const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;
const OTHER = `sha256:${"c".repeat(64)}`;
const NODE = "node:22-bookworm-slim";

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: "Go", pushedAt: AT };
};

function secured() {
  const made = setup({ web: WEB_ON });
  const objects = securityObjects();
  made.deps.ui.security = securityPortWith(objects, [seen(SHOP_ID, SHOP)], {
    head: async () => COMMIT_1,
    alerts: async () => ({ ok: true, note: "", findings: [] }),
  });
  return { ...made, objects, saved: objects.saved };
}

const summaryIn = (saved: Map<string, unknown>): SummaryDoc => readSummaryDoc(saved.get(SECURITY_KEYS.summary));
const findingsIn = (saved: Map<string, unknown>) => (saved.get(SECURITY_KEYS.findings(SHOP_ID)) as FindingsDoc).findings;

const SCAN: ScanClaims = { v: 1, kind: "scan", runId: RUN, repo: SHOP, repoId: SHOP_ID, commit: COMMIT_1, exp: NOW / 1000 + 3600 };
const ADVISORIES: AdvisoriesClaims = { v: 1, kind: "advisories", runId: "aaaaaaaaaaaa", exp: NOW / 1000 + 3600 };
type Route = "/runs/input" | "/runs/upload" | "/runs/result" | "/runs/token" | "/runs/security";
const scanCall = (deps: Deps, route: Route, body?: unknown) => handleScanTask({ route, claims: SCAN, token: "task-token", body, deps });
const gatherCall = (deps: Deps, route: Route, body?: unknown) => handleAdvisoriesTask({ route, claims: ADVISORIES, token: "task-token", body, deps });

/** A CVE in a package of the base image, as the worker reports it: one place, the FROM. */
const inBase = (
  id: string,
  change: { path?: string; line?: number; fix?: "move-pin" | "upgrade" | "none"; name?: string; severity?: string; score?: number } = {},
) => ({
  kind: "image",
  severity: change.severity ?? "high",
  title: `${change.name ?? "openssl"}: ${id}`,
  place: { path: change.path ?? "Dockerfile", line: change.line ?? 1, commit: COMMIT_1 },
  image: NODE,
  vulnerability: {
    id,
    aliases: [],
    cvss: [{ score: change.score ?? 8.1, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N", version: "3.1", by: "nvd" }],
    exploited: false,
    package: { ecosystem: "Debian:12", name: change.name ?? "openssl" },
    versions: ["3.0.11-1~deb12u2"],
    fixedIn: change.fix === "none" ? null : "3.0.15-1~deb12u1",
  },
  anchor: "",
  source: { key: BASE_IMAGES, ref: id },
  base:
    change.fix === "none" || change.fix === "upgrade"
      ? { image: NODE, platform: "linux/amd64", digest: OLD, pinned: false, latest: null, fix: change.fix }
      : { image: NODE, platform: "linux/amd64", digest: OLD, pinned: true, latest: NEW, fix: "move-pin" },
});

const imageRead = (change: Record<string, unknown> = {}) => ({
  image: NODE,
  platform: "linux/amd64",
  places: [
    { path: "Dockerfile", line: 1 },
    { path: "api/Dockerfile", line: 3 },
  ],
  read: true,
  note: "",
  digest: OLD,
  latest: NEW,
  found: 2,
  counted: 41,
  ...change,
});

const report = (change: Record<string, unknown> = {}) => ({
  v: 1,
  repo: SHOP,
  commit: COMMIT_1,
  startedAt: AT,
  endedAt: AT,
  data: null,
  scanners: [
    { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
    { key: BASE_IMAGES, version: "0.58.0", ok: true, note: "", seconds: 40 },
  ],
  looked: ["dependency", "image"],
  findings: [inBase("CVE-2024-5535"), inBase("CVE-2024-5535", { path: "api/Dockerfile", line: 3 })],
  images: [imageRead()],
  leftOut: 0,
  ...change,
});

function upload(saved: Map<string, unknown>, key: string, value: unknown) {
  const text = JSON.stringify(value);
  saved.set(key, text);
  return { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

/** The scanners of a report, as the control function reads them. */
function readReportedScanners(scanners: unknown[]) {
  const read = readScanReport({ v: 1, repo: SHOP, commit: COMMIT_1, startedAt: AT, endedAt: AT, data: null, scanners: scanners.map((one, at) => ({ ...(one as object), key: at === 0 ? "trivy" : BASE_IMAGES })), looked: [], findings: [], leftOut: 0 });
  if (typeof read === "string") throw new Error(read);
  return read.report.scanners;
}

const handIn = (saved: Map<string, unknown>, value: unknown) => ({
  status: "done",
  summary: "found",
  report: upload(saved, SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report), value),
  inventory: null,
});

describe("a scan's base images", () => {
  it("are given an address to keep what is inside one digest, and the trivy piece's address with the data", async () => {
    const { deps, saved } = secured();
    const asked = bodyOf(await scanCall(deps, "/runs/upload", { what: "image", digest: OLD, bytes: 2048 }));
    expect(asked).toEqual({ url: `https://bucket.test/${imageListKey(OLD)}?put=1200&bytes=2048`, contentType: "application/json", bytes: 2048 });
    expect(imageListKey(OLD)).toBe(`config/security/images/sha256-${"a".repeat(64)}.cdx.json`);
    // Kept already: signed again all the same, for the same content is harmless to write twice.
    saved.set(imageListKey(OLD), "{}");
    expect((await scanCall(deps, "/runs/upload", { what: "image", digest: OLD, bytes: 2048 })).statusCode).toBe(200);
    for (const bad of [{ what: "image", digest: "sha256:nope", bytes: 10 }, { what: "image", digest: OLD, bytes: 64_000_000 }, { what: "image", digest: OLD }]) {
      expect((await scanCall(deps, "/runs/upload", bad)).statusCode).toBe(400);
    }

    const piece = { name: TRIVY_DB_PIECE, ecosystem: null, bytes: 900_000_000, sha256: "d".repeat(64), at: AT };
    saved.set(SECURITY_KEYS.data, manifest([piece]));
    const input = bodyOf(await scanCall(deps, "/runs/input"));
    expect(input.sources).toEqual(expect.arrayContaining([BASE_IMAGES, TRIVY_DB]));
    expect((input.data as { urls: Record<string, string> }).urls[TRIVY_DB_PIECE]).toBe(`https://bucket.test/${SECURITY_KEYS.piece(TRIVY_DB_PIECE)}?get=1200`);
  });

  it("are told which digests' lists are kept, before anything is downloaded", async () => {
    const { deps, saved } = secured();
    saved.set(imageListKey(OLD), '{"bomFormat":"CycloneDX"}');
    const response = await scanCall(deps, "/runs/security", { what: "images", digests: [OLD, NEW, OLD, "latest"] });
    expect(response.statusCode).toBe(200);
    const answer = bodyOf(response);
    expect(answer).toEqual({ kept: { [OLD]: { url: `https://bucket.test/${imageListKey(OLD)}?get=${IMAGE_LIST_SECONDS}`, bytes: 25 } } });
    expect(readImagesAnswer(answer).kept[OLD]?.bytes).toBe(25);
    expect(bodyOf(await scanCall(deps, "/runs/security", { what: "images", digests: [] }))).toEqual({ kept: {} });
    // Anything but an images ask is refused.
    for (const bad of [{ what: "data" }, { what: "images" }, { what: "images", digests: "sha256:x" }, null]) {
      expect((await scanCall(deps, "/runs/security", bad)).statusCode).toBe(400);
    }
  });

  it("are kept on the repository and shown by its tab, the last scan's replacing the one before", async () => {
    const { deps, saved } = secured();
    const merged = await scanCall(deps, "/runs/result", handIn(saved, report()));
    expect(bodyOf(merged)).toMatchObject({ merged: true, fresh: 1 });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.images).toEqual([expect.objectContaining({ image: NODE, digest: OLD, counted: 41 })]);
    // One finding for the CVE in the base, wherever a Dockerfile names it.
    const [finding] = findingsIn(saved);
    expect(findingsIn(saved)).toHaveLength(1);
    expect(finding!.places.map((place) => `${place.path}:${place.line}`).sort()).toEqual(["Dockerfile:1", "api/Dockerfile:3"]);
    expect(finding!.base).toMatchObject({ fix: "move-pin", latest: NEW });

    const data = bodyOf(await http(asApp("GET", "/api/security/repositories"), deps));
    expect(isSecurityReposData(data)).toBe(true);
    const [repo] = data.repos as { images?: unknown[] }[];
    expect(repo!.images).toEqual([
      { image: NODE, platform: "linux/amd64", places: ["Dockerfile:1", "api/Dockerfile:3"], read: true, note: null, found: 2, counted: 41, ships: true, severe: 0, severeFixed: 0 },
    ]);

    const unread = imageRead({ image: "private.example.com/base:1", read: false, note: "Its registry asks for a sign-in.", digest: null, latest: null, found: 0, counted: 0 });
    await scanCall(deps, "/runs/result", handIn(saved, report({ images: [unread] })));
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.images!.map((one) => [one.image, one.read])).toEqual([["private.example.com/base:1", false]]);

    await scanCall(deps, "/runs/result", handIn(saved, report({ images: [], findings: [] })));
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.images).toBeUndefined();
    expect((bodyOf(await http(asApp("GET", "/api/security/repositories"), deps)).repos as { images?: unknown }[])[0]!.images).toBeUndefined();
  });

  it("that could not all be read leave the rest merged, the shortfall said, and their findings open", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, report()));
    const short = report({
      scanners: [
        { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
        { key: BASE_IMAGES, version: "0.58.0", ok: false, note: "1 of 2 images took too long", seconds: 720 },
      ],
      findings: [],
      images: [imageRead({ read: false, note: "It took longer than 6 minutes to read.", found: 0, counted: 0 })],
    });
    expect(bodyOf(await scanCall(deps, "/runs/result", handIn(saved, short)))).toMatchObject({ merged: true, fixed: 0 });
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last.ok).toBe(false);
    expect(last.detail).toContain(`${BASE_IMAGES} did not finish: 1 of 2 images took too long`);
    // base-images did not end well, so the look does not speak for it: its finding is not fixed.
    expect(findingsIn(saved).map((finding) => finding.state)).toEqual(["new"]);
  });
});

describe("findings cut for size, and base images' CVEs no longer counted", () => {
  it("a cut for size reads Scanned with its line, and closes nothing of the scanner it was cut from", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, report()));
    const cut = report({
      scanners: [
        { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
        { key: BASE_IMAGES, version: "0.77.0", ok: false, partial: true, note: "20 findings in base images were left out: they are at most 500 of a scan's.", seconds: 40 },
      ],
      findings: [],
      leftOut: 20,
    });
    expect(bodyOf(await scanCall(deps, "/runs/result", handIn(saved, cut)))).toMatchObject({ merged: true, fixed: 0 });
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last.ok).toBe(true);
    expect(last.detail).toContain("20 findings in base images were left out: they are at most 500 of a scan's.");
    expect(findingsIn(saved).map((finding) => finding.state)).toEqual(["new"]);
  });

  it("an older worker's cut, whoever it was cut from, reads Scanned and closes nothing", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, report()));
    expect(bodyOf(await scanCall(deps, "/runs/result", handIn(saved, report({ findings: [], leftOut: 274 }))))).toMatchObject({ merged: true, fixed: 0 });
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last.ok).toBe(true);
    expect(last.detail).toContain("274 findings were left out: there were more than a scan hands in.");
    expect(findingsIn(saved).map((finding) => finding.state)).toEqual(["new"]);
  });

  it("kept findings the rule no longer counts leave without a fixed in the trend; one no longer seen at all is fixed", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, report({ findings: [inBase("CVE-2024-5535"), inBase("CVE-2024-2961", { name: "libc6", fix: "none" }), inBase("CVE-2023-4911", { name: "libc6", fix: "none" })] })));
    expect(findingsIn(saved)).toHaveLength(3);
    // The next scan: 2961 still there, counted and not listed; 4911 gone from the image; 5535 still listed.
    const next = report({ findings: [inBase("CVE-2024-5535")], unlisted: [{ image: NODE, platform: "linux/amd64", cves: ["libc6 CVE-2024-2961"] }] });
    expect(bodyOf(await scanCall(deps, "/runs/result", handIn(saved, next)))).toMatchObject({ merged: true, fixed: 1 });
    const left = findingsIn(saved);
    expect(left.map((finding) => [finding.vulnerability!.id, finding.state])).toEqual([
      ["CVE-2024-5535", "new"],
      ["CVE-2023-4911", "fixed"],
    ]);
    const trend = saved.get(SECURITY_KEYS.trend) as { days: { fixed: number }[] };
    expect(trend.days.at(-1)!.fixed).toBe(1);
  });
});

describe("a scan whose base images could not all be checked, through nobody's failure", () => {
  const dockerfileCheck = {
    kind: "image",
    severity: "medium",
    title: "The image runs as root",
    place: { path: "Dockerfile", line: 1, commit: COMMIT_1 },
    image: null,
    vulnerability: null,
    rule: { id: "DS002", name: "Image user should not be root" },
    anchor: "a1b2c3d4e5f6a7b8c9d0",
    source: { key: "trivy", ref: "DS002" },
  };
  const partial = { key: BASE_IMAGES, version: "0.77.0", ok: false, partial: true, note: "1 of 2 base images was not read: ghcr.io asks for a sign-in to read it, and no credential is given to scans.", seconds: 30 };

  it("reads Scanned with the plain line, closes nothing of the base images, and Trivy's Dockerfile checks close as before", async () => {
    const { deps, saved } = secured();
    const first = report({
      scanners: [
        { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
        { key: "trivy", version: "0.77.0", ok: true, note: "", seconds: 3 },
        { key: BASE_IMAGES, version: "0.77.0", ok: true, note: "", seconds: 40 },
      ],
      findings: [inBase("CVE-2024-5535"), dockerfileCheck],
    });
    await scanCall(deps, "/runs/result", handIn(saved, first));
    const second = report({
      scanners: [
        { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
        { key: "trivy", version: "0.77.0", ok: true, note: "", seconds: 3 },
        partial,
      ],
      findings: [],
      images: [imageRead({ read: false, note: "Not read: ghcr.io asks for a sign-in to read it, and no credential is given to scans.", found: 0, counted: 0 })],
    });
    expect(bodyOf(await scanCall(deps, "/runs/result", handIn(saved, second)))).toMatchObject({ merged: true, fixed: 1 });
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last.ok).toBe(true);
    expect(last.detail).toContain(partial.note);
    expect(last.detail).not.toContain(BASE_IMAGES);
    const states = Object.fromEntries(findingsIn(saved).map((finding) => [finding.sources[0]!.key, finding.state]));
    expect(states).toEqual({ [BASE_IMAGES]: "new", trivy: "fixed" });
  });

  it("reads Failed when one scanner failed beside it", async () => {
    const { deps, saved } = secured();
    const mixed = report({
      scanners: [{ key: OSV, version: "1", ok: false, note: "the data could not be read", seconds: 1 }, partial],
      findings: [],
    });
    await scanCall(deps, "/runs/result", handIn(saved, mixed));
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last.ok).toBe(false);
    expect(last.detail).toContain(partial.note);
  });

  it("is read from a report only with ok false", () => {
    const read = readReportedScanners([{ ...partial, ok: true }, partial]);
    expect(read.map((one) => one.partial)).toEqual([undefined, true]);
  });
});

const manifest = (pieces: DataManifest["pieces"]): DataManifest => ({
  v: 1,
  version: "20280115T080000Z",
  builtAt: AT,
  runId: ADVISORIES.runId,
  sources: [{ name: "osv", ok: true, at: AT, records: 10, note: "" }],
  pieces,
});

describe("Trivy's database as data", () => {
  it("is gathered when on, uploaded as a piece, and kept in the manifest like any other", async () => {
    const { deps, saved } = secured();
    expect(bodyOf(await gatherCall(deps, "/runs/input")).sources).toContain(TRIVY_DB);
    saved.set(SECURITY_KEYS.settings, { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: false }, sources: { [TRIVY_DB]: false } });
    expect(bodyOf(await gatherCall(deps, "/runs/input")).sources).not.toContain(TRIVY_DB);

    // Only the gathering that is going uploads.
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: { runId: ADVISORIES.runId, by: null, startedAt: AT, endedAt: null, ok: null, summary: null }, last: null });
    const big = 4_900_000_000;
    const asked = bodyOf(await gatherCall(deps, "/runs/upload", { what: "piece", name: TRIVY_DB_PIECE, bytes: big }));
    expect(asked).toEqual({ url: `https://bucket.test/${SECURITY_KEYS.piece(TRIVY_DB_PIECE)}?put=1200&bytes=${big}`, contentType: "application/gzip", bytes: big });

    const pieces = [
      { name: "osv/npm.zip", ecosystem: "npm", bytes: 4, sha256: "a".repeat(64), at: AT },
      { name: TRIVY_DB_PIECE, ecosystem: null, bytes: 6, sha256: "b".repeat(64), at: AT },
    ];
    saved.set(SECURITY_KEYS.piece("osv/npm.zip"), "abcd");
    expect((await gatherCall(deps, "/runs/security", { what: "data", data: manifest(pieces) })).statusCode).toBe(409);
    saved.set(SECURITY_KEYS.piece(TRIVY_DB_PIECE), "trivy!");
    expect((await gatherCall(deps, "/runs/security", { what: "data", data: manifest(pieces) })).statusCode).toBe(200);
    expect((saved.get(SECURITY_KEYS.data) as DataManifest).pieces.map((piece) => piece.name)).toEqual(["osv/npm.zip", TRIVY_DB_PIECE]);
  });
});

describe("Settings, for the base images", () => {
  it("lists both sources with what they do, and lets Trivy's data be off while base images are on", async () => {
    const { deps } = secured();
    const read = bodyOf(await http(asApp("GET", "/api/security/settings"), deps));
    expect(isSecuritySettingsData(read)).toBe(true);
    const sources = read.sources as { key: string; what: string; on: boolean }[];
    expect(sources.find((one) => one.key === BASE_IMAGES)).toMatchObject({ on: true, what: expect.stringContaining("only when the image ships (not a build stage) and the CVE has a fix") });
    expect(sources.find((one) => one.key === TRIVY_DB)).toMatchObject({ on: true, what: expect.stringContaining("Linux distributions") });

    const saved = await http(asApp("PUT", "/api/security/settings", JSON.stringify({ ...read, sources: sources.map((one) => ({ ...one, on: one.key !== TRIVY_DB })) })), deps);
    expect(saved.statusCode).toBe(200);
    const after = bodyOf(saved).sources as { key: string; on: boolean }[];
    expect(after.filter((one) => one.key === BASE_IMAGES || one.key === TRIVY_DB).map((one) => [one.key, one.on])).toEqual([
      [TRIVY_DB, false],
      [BASE_IMAGES, true],
    ]);
  });
});

const reported = (value: Record<string, unknown>): ReportedFinding => {
  const finding = readReportedFinding(value);
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

const pass = (findings: ReportedFinding[]): MergePass => ({
  repoId: SHOP_ID,
  repo: SHOP,
  at: AT,
  commit: COMMIT_1,
  scan: RUN,
  speaksFor: [BASE_IMAGES],
  findings,
});

describe("a base image's ticket", () => {
  async function kept(findings: Record<string, unknown>[]): Promise<KeptFinding[]> {
    const { deps, saved } = secured();
    await applyPass(deps, pass(findings.map(reported)));
    return findingsIn(saved);
  }

  it("is one for the base, and says exactly how to move the pin and which CVEs it removes", async () => {
    const findings = await kept([
      inBase("CVE-2024-5535"),
      inBase("CVE-2024-5535", { path: "api/Dockerfile", line: 3 }),
      inBase("CVE-2023-4911", { name: "libc6", score: 7.8 }),
      inBase("CVE-2024-2961", { name: "libc6", fix: "none", score: 7.3 }),
    ]);
    expect(findings).toHaveLength(3);
    expect(new Set(findings.map((finding) => finding.fixKey)).size).toBe(1);

    const { title, description } = ticketText(findings, { target: undefined, origin: ORIGIN, byRule: false });
    expect(title).toBe(`Move ${NODE} to its newest build (CVE-2023-4911, CVE-2024-5535)`);
    expect(description).toContain("## What to change");
    expect(description).toContain("- `Dockerfile`, line 1: the `FROM`");
    expect(description).toContain("- `api/Dockerfile`, line 3: the `FROM`");
    expect(description).toContain(`Old digest: \`${OLD}\``);
    expect(description).toContain(`New digest: \`${NEW}\``);
    expect(description).toContain("Change only the digest on those FROM lines");
    expect(description).toContain("## The CVEs it removes");
    expect(description).toContain("- CVE-2024-5535 (high): `Debian:12` package `openssl` `3.0.11-1~deb12u2` found, fixed in `3.0.15-1~deb12u1`");
    expect(description).toContain("- CVE-2023-4911 (high): `Debian:12` package `libc6`");
    // The one no newer build fixes is said apart: the move leaves it.
    expect(description).toContain("## What it does not remove");
    expect(description.split("## What it does not remove")[1]).toContain("CVE-2024-2961");
    expect(description).toContain("a CVE reads Fixed only when that scan no longer sees it");
    for (const finding of findings) expect(description).toContain(`${ORIGIN}/security/findings/${finding.id}`);
  });

  it("with no newer build that fixes them, says what is known and asks for a newer line of the same base", async () => {
    const findings = await kept([inBase("CVE-2024-2961", { name: "libc6", fix: "none" }), inBase("CVE-2024-33599", { name: "libc6", fix: "none", score: 9.1 })]);
    const { title, description } = ticketText(findings, { target: undefined, origin: null, byRule: true });
    expect(title).toBe(`Move ${NODE} to a newer base that fixes CVE-2024-33599, CVE-2024-2961`);
    expect(description).toContain("## What is known");
    expect(description).toContain(`- The image: \`${NODE}\`, build \`${OLD}\``);
    expect(description).toContain("No newer build of this tag fixes these CVEs");
    expect(description).toContain("- CVE-2024-33599 (critical): `Debian:12` package `libc6`");
    expect(description).toContain("Find a newer line of the same base: a newer version of `node`");
    expect(description).toContain("Keep the application working");
    expect(description).toContain("Say in the pull request which base you chose and why");
    expect(description).toContain("a CVE reads Fixed only when that scan no longer sees it");
    expect(description).not.toContain("Old digest");
  });

  it("with a fix in the distribution, asks for an upgrade step after the FROM, or a newer tag", async () => {
    const findings = await kept([
      inBase("CVE-2024-5535", { fix: "upgrade", line: 103 }),
      inBase("CVE-2024-2961", { name: "libc6", fix: "upgrade", line: 103, score: 7.3 }),
    ]);
    const { title, description } = ticketText(findings, { target: undefined, origin: null, byRule: false });
    expect(title).toBe(`Upgrade 2 packages in ${NODE} at Dockerfile:103 (CVE-2024-2961, CVE-2024-5535)`);
    expect(description).toContain("has fixed these 2 CVEs, and the newest build of");
    expect(description).toContain("- `Dockerfile`, line 103");
    expect(description).toContain("RUN apt-get update && apt-get install -y --only-upgrade libc6 openssl && rm -rf /var/lib/apt/lists/*");
    expect(description).toContain("Or, if a newer tag of the same base already carries the fixed versions");
    expect(description).toContain("- CVE-2024-5535 (high): `Debian:12` package `openssl` `3.0.11-1~deb12u2` found, fixed in `3.0.15-1~deb12u1`");
    expect(description).toContain("upgrades the packages listed, or the FROM names a newer tag");
    expect(description).not.toContain("Find a newer line");
    expect(description).not.toContain("## What it does not remove");
  });

  it("an upgrade's ticket names the CVEs it carries that nothing fixes yet", async () => {
    const findings = await kept([inBase("CVE-2024-5535", { fix: "upgrade", line: 103 }), inBase("CVE-2024-33599", { name: "zlib1g", fix: "none", line: 103 })]);
    const { description } = ticketText(findings, { target: undefined, origin: null, byRule: false });
    expect(description).toContain("found 2 known CVEs in the base image");
    expect(description.split("## The CVEs it removes")[1]!.split("## What it does not remove")[0]).not.toContain("CVE-2024-33599");
    const left = description.split("## What it does not remove")[1]!;
    expect(left).toContain("Neither a newer build of this tag nor an upgrade of its packages fixes this one yet. Leave it to a later change; this ticket is the upgrade.");
    expect(left).toContain("CVE-2024-33599");
  });

  it("with both kinds of fix, moves the pin and then upgrades what today's build still has: nothing attached is left out", async () => {
    // As one scan reports them: the pin's move removes one CVE, today's build still has the other, which Debian fixed.
    const still = { ...inBase("CVE-2024-2961", { name: "libc6", score: 7.3 }), base: { image: NODE, platform: "linux/amd64", digest: OLD, pinned: true, latest: NEW, fix: "upgrade" } };
    const findings = await kept([inBase("CVE-2024-5535"), still]);
    const { title, description } = ticketText(findings, { target: undefined, origin: null, byRule: false });
    expect(title).toBe(`Move ${NODE} to its newest build and upgrade libc6 (CVE-2024-5535, CVE-2024-2961)`);
    expect(description).toContain(`New digest: \`${NEW}\``);
    expect(description).toContain("RUN apt-get update && apt-get install -y --only-upgrade libc6 && rm -rf /var/lib/apt/lists/*");
    expect(description.indexOf("New digest")).toBeLessThan(description.indexOf("--only-upgrade"));
    expect(description.split("## The CVEs the upgrade removes")[1]).toContain("CVE-2024-2961");
    expect(description).not.toContain("## What it does not remove");
    expect(description).not.toContain("Leave it to a later change");
    expect(description).toContain(`- [ ] Every FROM above pins \`${NEW}\``);
    expect(description).toContain("upgrades the packages listed");
    expect(description).toContain("no longer sees the CVEs the move and the upgrade remove");
  });

  it("in a ticket of several fixes, says each part its fix has: the move, the upgrade, and what neither removes", async () => {
    const still = { ...inBase("CVE-2024-2961", { name: "libc6", score: 7.3 }), base: { image: NODE, platform: "linux/amd64", digest: OLD, pinned: true, latest: NEW, fix: "upgrade" } };
    const howOf = (findings: Parameters<typeof ticketText>[0]) =>
      severalText([findings], { target: undefined, origin: null }).description.split("\n").find((line) => line.startsWith("How to fix it: "))!;

    const mixed = howOf(await kept([inBase("CVE-2024-5535"), still, inBase("CVE-2024-33599", { name: "zlib1g", fix: "none" })]));
    expect(mixed).toContain(`Move the pin on the \`FROM\` lines above from \`${OLD}\` to \`${NEW}\``);
    expect(mixed).toContain("Then, right after each `FROM`, add one step that upgrades `libc6` with the image's own package tool.");
    expect(mixed).toContain("No newer build of this tag fixes 1 of these CVEs yet: leave it to a later change.");
    expect(mixed).not.toContain("change nothing else");

    // An upgrade with one nothing fixes yet: said too.
    expect(howOf(await kept([inBase("CVE-2024-5535", { fix: "upgrade" }), inBase("CVE-2024-33599", { name: "zlib1g", fix: "none" })]))).toBe(
      "How to fix it: Right after each `FROM` above, add one step that upgrades `openssl` with the image's own package tool. Neither a newer build of this tag nor an upgrade fixes 1 of these CVEs yet: leave it to a later change.",
    );

    // The move alone: nothing else of the FROM lines changes.
    expect(howOf(await kept([inBase("CVE-2024-5535")]))).toBe(
      `How to fix it: Move the pin on the \`FROM\` lines above from \`${OLD}\` to \`${NEW}\`, and change nothing else of them.`,
    );
  });

  it("upgrades each package with its own ecosystem's tool, and never puts a language package in the distribution's", async () => {
    const lodash = { ...inBase("GHSA-35jh-r3h4-6jhm", { fix: "upgrade" }), vulnerability: { ...inBase("GHSA-35jh-r3h4-6jhm").vulnerability, package: { ecosystem: "npm", name: "lodash" }, fixedIn: "4.17.21" } };
    const findings = await kept([inBase("CVE-2024-5535", { fix: "upgrade" }), lodash]);
    const { description } = ticketText(findings, { target: undefined, origin: null, byRule: false });
    expect(description).toContain("RUN apt-get update && apt-get install -y --only-upgrade openssl && rm -rf /var/lib/apt/lists/*");
    expect(description).not.toMatch(/apt-get[^\n]*lodash/);
    expect(description).toContain("`lodash`");
  });

  it("is made once, and every open finding of the base gets it", async () => {
    const { deps, saved } = secured();
    const made: { title: string }[] = [];
    const ops = deps.ui.ops;
    deps.ui.ops = new Proxy(ops, {
      get: (target, name) =>
        name === "tickets"
          ? { create: async ({ title }: { title: string }) => (made.push({ title }), { key: "ENG-900", url: "https://linear.app/acme/issue/ENG-900", made: true }) }
          : Reflect.get(target, name),
    });
    await applyPass(deps, pass([inBase("CVE-2024-5535"), inBase("CVE-2023-4911", { name: "libc6" }), inBase("CVE-2024-2961", { name: "libc6", fix: "none" })].map(reported)));
    const first = findingsIn(saved)[0]!;
    const response = await http(asApp("POST", `/api/security/findings/${first.id}/ticket`, JSON.stringify({ start: false })), deps);
    expect(response.statusCode).toBe(200);
    expect(made).toHaveLength(1);
    expect(findingsIn(saved).map((finding) => finding.ticket?.key)).toEqual(["ENG-900", "ENG-900", "ENG-900"]);
  });
});

describe("a base image's ticket with many CVEs", () => {
  it("lists them up to its bound, counts the rest, and keeps its criteria whole", async () => {
    const { deps, saved } = secured();
    const many = Array.from({ length: 60 }, (_, at) => inBase(`CVE-2024-${String(10000 + at)}`, { name: `lib${at}`, fix: at % 2 === 0 ? "move-pin" : "none" }));
    await applyPass(deps, pass(many.map(reported)));
    const { description } = ticketText(findingsIn(saved), { target: undefined, origin: ORIGIN, byRule: false });
    expect(description).toContain("- and 5 more");
    expect(description).toContain("- and 22 more");
    expect(description).toContain("## Acceptance criteria");
    expect(description.endsWith("…")).toBe(false);
  });
});

describe("a base image's ticket, from a hostile image", () => {
  it("carries none of the image's markdown, HTML or mentions, and shows its words in code spans", async () => {
    const { deps, saved } = secured();
    const hostile = [
      { ...inBase("CVE-2024-1001", { name: "[x](http://evil.example)" }) },
      { ...inBase("CVE-2024-1002", { name: "<script>alert(1)</script>" }) },
      { ...inBase("CVE-2024-1003", { name: "@someone" }) },
      {
        ...inBase("CVE-2024-1004", { name: "libc6" }),
        vulnerability: { ...inBase("CVE-2024-1004").vulnerability, package: { ecosystem: "Debian <b>12</b>", name: "libc6" }, versions: ["[v](https://x.example)", "2.36"], fixedIn: "@here" },
      },
    ];
    await applyPass(deps, pass(hostile.map(reported)));
    const { title, description } = ticketText(findingsIn(saved), { target: undefined, origin: ORIGIN, byRule: false });
    for (const text of [title, description]) {
      expect(text).not.toContain("<script>");
      expect(text).not.toContain("](http");
      expect(text).not.toContain("@someone");
      expect(text).not.toContain("@here");
      expect(text).not.toContain("<b>");
    }
    expect(description).toContain("package `unreadable-name`");
    expect(description).toContain("- CVE-2024-1004 (high): `unknown` package `libc6` `2.36` found");
  });
});
