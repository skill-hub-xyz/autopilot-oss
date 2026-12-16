import { execFileSync } from "node:child_process";
import { ClaudeAccess } from "../src/claude-access";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { readScanReport, type DataManifest } from "@autopilot/core/security";
import { RunEvents } from "../src/emit";
import { exec, type Exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { TaskContext } from "../src/modes";
import { runScan } from "../src/modes/scan";
import type { Download, Upload } from "../src/security/data-files";
import { listKey } from "../src/security/images/read";
import { CUT_OFF, type ScannerIdentity } from "../src/security/scanner";
import type { RegistryFetch } from "../src/security/images/registry";
import { makeWorkDir } from "../src/workdir";

/**
 * The base images' real path, inside the worker's image: a real Trivy, as the scanners' user,
 * reading an image from the disk in a work folder made exactly as a real task's, through the
 * real scan. CI runs it as root with no network (see .github/actions/build-and-test); skipped
 * where the image's scanners' user is not set, as on a laptop.
 *
 * The image is built here, on disk: one layer of Alpine 3.16's files with busybox 1.35.0-r13
 * in its package database, served to the scan by a stand-in for its registry. No registry is
 * asked and nothing is pulled.
 *
 * The first test needs no vulnerability data: it proves the download, the listing as the
 * scanners' user, and the list kept. The second, named for it, matches against Trivy's real
 * database of the day, which CI downloads before the network is cut (AUTOPILOT_TEST_TRIVY_DB).
 * It depends on that data and on the day: Alpine's record of CVE-2022-30065 (busybox, fixed in
 * 1.35.0-r15) must still be in it.
 */

const SCANNER_UID = process.env.AUTOPILOT_SCANNER_UID;
const inImage = SCANNER_UID !== undefined && SCANNER_UID !== "";
const REAL_DB = process.env.AUTOPILOT_TEST_TRIVY_DB ?? "";
const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** The image's launcher that cuts the scanners off from the network (apps/worker/no-network.c). */
const NO_NETWORK = process.env.AUTOPILOT_SCANNER_NO_NETWORK ?? "";

const sha = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Alpine 3.16 with busybox 1.35.0-r13: what Trivy reads to know the distribution and its packages. */
const ALPINE_FILES: Record<string, string> = {
  "etc/alpine-release": "3.16.0\n",
  "etc/os-release": 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.16.0\nPRETTY_NAME="Alpine Linux v3.16"\n',
  "lib/apk/db/installed": ["C:Q1AAAAAAAAAAAAAAAAAAAAAAAAAAA=", "P:busybox", "V:1.35.0-r13", "A:x86_64", "S:500000", "I:950000", "T:Size optimized toolbox", "U:https://busybox.net/", "L:GPL-2.0-only", "o:busybox", "", ""].join("\n"),
};

/** The image, as a registry serves it: a manifest, its config and its one layer. */
function buildImage(root: string) {
  const files = path.join(root, "rootfs");
  for (const [name, text] of Object.entries(ALPINE_FILES)) {
    mkdirSync(path.dirname(path.join(files, name)), { recursive: true });
    writeFileSync(path.join(files, name), text);
  }
  const tarFile = path.join(root, "layer.tar");
  execFileSync("tar", ["-cf", tarFile, "-C", files, "etc", "lib"]);
  const tar = readFileSync(tarFile);
  const layer = gzipSync(tar);
  const config = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux", config: {}, rootfs: { type: "layers", diff_ids: [sha(tar)] } }));
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: config.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: sha(layer), size: layer.length }],
    }),
  );
  const serve: RegistryFetch = async (url) => {
    const name = url.split("/").at(-1)!;
    if (url === "https://registry-1.docker.io/v2/library/alpine/manifests/3.16" || name === sha(manifest)) {
      return new Response(new Uint8Array(manifest), { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } });
    }
    if (name === sha(config)) return new Response(new Uint8Array(config));
    if (name === sha(layer)) return new Response(new Uint8Array(layer));
    return new Response("", { status: 404 });
  };
  return { serve, digest: sha(manifest) };
}

/** A tar.gz as Trivy's database layer is, of a database that cannot be read: enough to prove the listing alone. */
function brokenDb(root: string): Buffer {
  const dir = path.join(root, "broken-db");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "trivy.db"), "not a database");
  writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ Version: 2, NextUpdate: "2099-01-01T00:00:00Z", UpdatedAt: "2026-12-11T00:00:00Z" }));
  execFileSync("tar", ["-czf", path.join(root, "broken-db.tar.gz"), "-C", dir, "trivy.db", "metadata.json"]);
  return readFileSync(path.join(root, "broken-db.tar.gz"));
}

describe.skipIf(!inImage)("the base images, read by the real Trivy inside the worker image (skipped where its scanners are not installed)", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const one of roots) rmSync(one, { recursive: true, force: true });
  });

  async function scanWith(db: Buffer) {
    const root = mkdtempSync(path.join(tmpdir(), "images-real-"));
    roots.push(root);
    const image = buildImage(root);
    // A repository of one commit whose Dockerfile starts from the image.
    const source = path.join(root, "source");
    mkdirSync(source);
    writeFileSync(path.join(source, "Dockerfile"), "FROM alpine:3.16\nRUN true\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd: source, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    const commit = git("rev-parse", "HEAD");

    const manifest: DataManifest = {
      v: 1,
      version: "20261211T060000Z",
      builtAt: "2026-12-11T06:00:00.000Z",
      runId: "0123456789ab",
      sources: [{ name: "trivy-db", ok: true, at: "2026-12-11T06:00:00.000Z", records: 1, note: "" }],
      pieces: [{ name: "trivy/db.tar.gz", ecosystem: null, bytes: db.length, sha256: sha(db).slice(7), at: "2026-12-11T06:00:00.000Z" }],
    };
    const download: Download = async (url) =>
      url === "https://bucket.s3.amazonaws.com/trivy/db.tar.gz" ? new Response(new Uint8Array(db)) : new Response("missing", { status: 404 });
    const uploads: { what: string; bytes: Buffer }[] = [];
    let asked = "";
    const upload: Upload = async (url, _headers, body) => {
      uploads.push({ what: url.split("/").at(-1)!, bytes: Buffer.isBuffer(body) ? body : readFileSync(body.file) });
      return { ok: true, status: 200 };
    };
    const logged: string[] = [];
    const log = new RunLog(Date.now, (line) => logged.push(line));
    // Every program started as the scanners' user, by what it started: each must go through the launcher.
    const started: string[] = [];
    const scanner: ScannerIdentity = {
      uid: Number(SCANNER_UID),
      gid: Number(process.env.AUTOPILOT_SCANNER_GID ?? SCANNER_UID),
      home: process.env.AUTOPILOT_SCANNER_HOME ?? "/home/scanner",
      noNetwork: NO_NETWORK,
    };
    const noting: Exec = async (command, args, options) => {
      if (options.uid === scanner.uid) started.push([command, ...args.slice(0, 1)].join(" "));
      return await exec(command, args, options);
    };
    // The work folder exactly as main.ts makes every task's.
    const work = await makeWorkDir(process.env);
    roots.push(work);
    const ctx: TaskContext = {
      control: {
        input: async () => ({
          kind: "scan",
          repo: "acme/fixture",
          repoId: 1,
          commit,
          cloneUrl: source,
          github: { token: "made-up-token-for-the-self-test", expiresAt: "" },
          sources: ["trivy-db", "base-images"],
          data: { manifest, urls: { "trivy/db.tar.gz": "https://bucket.s3.amazonaws.com/trivy/db.tar.gz" } },
          salt: "ab12cd34ef56ab12",
        }),
        result: async () => undefined,
        uploadUrl: async () => null,
        uploadFor: async (what) => {
          if (what.what === "image") asked = String(what.digest);
          return { url: `https://bucket.s3.amazonaws.com/${what.what}`, contentType: "application/json", bytes: what.bytes };
        },
        say: async () => ({ kept: {} }),
      },
      exec: noting,
      log,
      events: new RunEvents("0123456789ab", log, () => undefined),
      workDir: work,
      runId: "0123456789ab",
      home: "/root",
      path: IMAGE_PATH,
      agent: { home: "/home/agent" },
      reviewer: { home: "/home/reviewer" },
      scanner,
      claudeCommand: ["false"],
      codexCommand: ["false"],
      claude: ClaudeAccess.direct("unused"),
      mcpTokens: {},
      deadlineAt: Date.now() + 25 * 60_000,
      now: () => Date.now(),
      stopRequested: () => false,
    };
    await runScan(ctx, { allowLocalRemote: true, download, upload, registryFetch: image.serve });
    const reportBytes = uploads.find((one) => one.what === "report")?.bytes;
    const read = reportBytes ? readScanReport(JSON.parse(reportBytes.toString("utf8"))) : null;
    if (typeof read === "string") throw new Error(read);
    if (read) expect(read.refused).toEqual([]);
    // Trivy read the image cut off from the network: the scan said so, and started nothing as the scanners' user without the launcher.
    expect(logged.filter((line) => /cut off from the network/.test(line)).map((line) => line.replace(/^.*?(The scanners)/, "$1")), logged.join("\n")).toEqual([CUT_OFF]);
    const direct = started.filter((one) => !one.startsWith(`${NO_NETWORK} `));
    expect(direct, `started as the scanners' user without the launcher:\n${direct.join("\n")}`).toEqual([]);
    expect(started, "Trivy was not started through the launcher").toContain(`${NO_NETWORK} trivy`);
    return { image, uploads, asked, report: read?.report ?? null };
  }

  it("downloads the image, lists it as the scanners' user with no network, and keeps the list by its digest", async () => {
    const { image, uploads, asked, report } = await scanWith(brokenDb(mkdtempSync(path.join(tmpdir(), "db-"))));
    // Kept by the build its tag names, for its platform.
    expect(asked).toBe(listKey(image.digest, "linux/amd64"));
    const list = uploads.find((one) => one.what === "image");
    expect(list).toBeDefined();
    const bom = JSON.parse(list!.bytes.toString("utf8")) as { bomFormat?: string; components?: { name?: string; version?: string }[] };
    expect(bom.bomFormat).toBe("CycloneDX");
    expect(bom.components?.some((one) => one.name === "busybox" && one.version === "1.35.0-r13")).toBe(true);
    // The database cannot be read: the image is said not read, and the base images do not speak for the scan.
    expect(report).not.toBeNull();
    const run = report!.scanners.find((one) => one.key === "base-images");
    expect(run?.ok).toBe(false);
    expect(report!.images?.[0]).toMatchObject({ image: "alpine:3.16", read: false });
    expect(report!.images?.[0]?.note).toMatch(/^Not read: Trivy could not match it/);
  }, 10 * 60_000);

  it.skipIf(!existsSync(REAL_DB))(
    "matches it against Trivy's real database of the day (downloaded by CI; depends on Alpine's record of CVE-2022-30065 still being in it)",
    async () => {
      const { report } = await scanWith(readFileSync(REAL_DB));
      expect(report).not.toBeNull();
      expect(report!.scanners.find((one) => one.key === "base-images")).toMatchObject({ ok: true, note: "" });
      const busybox = report!.findings.find((one) => one.kind === "image" && one.vulnerability?.id === "CVE-2022-30065");
      expect(busybox).toBeDefined();
      expect(busybox!.vulnerability).toMatchObject({ package: { name: "busybox" }, versions: ["1.35.0-r13"], fixedIn: "1.35.0-r15" });
      expect(busybox!.place).toMatchObject({ path: "Dockerfile", line: 1 });
      // Alpine has fixed busybox and the image still carries the old one: a fix by upgrading the package.
      expect(busybox!.base).toMatchObject({ image: "alpine:3.16", pinned: false, fix: "upgrade" });
      expect(report!.images?.[0]).toMatchObject({ image: "alpine:3.16", read: true, ships: true });
    },
    10 * 60_000,
  );
});
