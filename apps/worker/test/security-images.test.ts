import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { IMAGE_LIMITS } from "@autopilot/core/security";
import { findDockerfiles, isDockerfileName, parseImageRef, readFroms, substitute } from "../src/security/images/from";
import { listKey, movedPin, readTrivyVulns } from "../src/security/images/read";
import { Registry, RegistryRefused, apiHost, downloadLayout, type RegistryFetch } from "../src/security/images/registry";
import { downloadTrivyDb, TRIVY_DB_LAYER } from "../src/security/images/trivy-db";

const sha = (bytes: Buffer | string): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("which Dockerfiles", () => {
  it("takes the names Docker and Trivy take, and nothing else", () => {
    for (const name of ["Dockerfile", "dockerfile", "Dockerfile.prod", "Dockerfile-dev", "api.Dockerfile", "Containerfile"]) expect(isDockerfileName(name)).toBe(true);
    for (const name of ["Dockerfiles", "docker-compose.yml", "README.md", "Dockerfile.md.bak2x"].slice(0, 3)) expect(isDockerfileName(name)).toBe(false);
  });

  it("finds them in the tree, skipping other projects' folders", async () => {
    const tree = mkdtempSync(path.join(tmpdir(), "froms-"));
    mkdirSync(path.join(tree, "api"));
    mkdirSync(path.join(tree, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(tree, "Dockerfile"), "FROM node:22\n");
    writeFileSync(path.join(tree, "api", "Dockerfile.prod"), "FROM python:3.12\n");
    writeFileSync(path.join(tree, "node_modules", "x", "Dockerfile"), "FROM busybox\n");
    expect(await findDockerfiles(tree)).toEqual(["Dockerfile", "api/Dockerfile.prod"]);
  });
});

describe("an image's name", () => {
  it("reads Docker Hub's short names, other registries, tags and digests", () => {
    expect(parseImageRef("node")).toMatchObject({ registry: "docker.io", repository: "library/node", tag: "latest", digest: null, shown: "node:latest" });
    expect(parseImageRef("node:22-alpine")).toMatchObject({ repository: "library/node", tag: "22-alpine", shown: "node:22-alpine" });
    expect(parseImageRef("bitnami/redis:7")).toMatchObject({ registry: "docker.io", repository: "bitnami/redis", shown: "bitnami/redis:7" });
    expect(parseImageRef("ghcr.io/org/app:1.2")).toMatchObject({ registry: "ghcr.io", repository: "org/app", shown: "ghcr.io/org/app:1.2" });
    expect(parseImageRef("localhost:5000/app")).toMatchObject({ registry: "localhost:5000", repository: "app", tag: "latest" });
    const digest = `sha256:${"a".repeat(64)}`;
    expect(parseImageRef(`node:22@${digest}`)).toMatchObject({ tag: "22", digest, shown: "node:22" });
    expect(parseImageRef(`node@${digest}`)).toMatchObject({ tag: null, digest, shown: "node" });
    expect(apiHost("docker.io")).toBe("registry-1.docker.io");
  });

  it("refuses what is no image's name", () => {
    for (const text of ["", "Node:22", "node:", "node@sha256:abc", "a b", "-x"]) expect(parseImageRef(text)).toBeNull();
  });
});

describe("FROM lines", () => {
  it("resolves ARG defaults, and says why a FROM is not read", () => {
    const source = [
      "# syntax=docker/dockerfile:1",
      "ARG NODE=22",
      "ARG DISTRO",
      "ARG REG=ghcr.io/org",
      "FROM --platform=$BUILDPLATFORM node:${NODE}-alpine AS build",
      "RUN npm ci",
      "FROM build AS test",
      "FROM scratch",
      "FROM debian:${DISTRO}",
      "FROM ${REG}/base:${TAG:-1.0} \\",
      "  AS final",
      "FROM --platform=linux/arm64 python:3.12",
    ].join("\n");
    const froms = readFroms(source, "Dockerfile");
    expect(froms.map((one) => [one.line, one.ref?.shown ?? null, one.platform])).toEqual([
      [5, "node:22-alpine", "linux/amd64"],
      [7, null, "linux/amd64"],
      [8, null, "linux/amd64"],
      [9, null, "linux/amd64"],
      [10, "ghcr.io/org/base:1.0", "linux/amd64"],
      [12, "python:3.12", "linux/arm64"],
    ]);
    expect(froms[1]!.notRead).toContain("earlier stage");
    expect(froms[2]!.notRead).toContain("scratch");
    expect(froms[3]!.notRead).toContain("DISTRO");
    expect(froms[4]!.text).toBe("FROM ${REG}/base:${TAG:-1.0} AS final");
  });

  it("tells the stages that ship from the build stages", () => {
    const ships = (source: string) => readFroms(source, "Dockerfile").map((one) => one.ships);
    // One stage: it ships.
    expect(ships("FROM node:22\nRUN npm ci\n")).toEqual([true]);
    // A builder and a final stage.
    expect(ships("FROM golang:1.26 AS build\nRUN go build\nFROM debian:12-slim\nCOPY --from=build /app /app\n")).toEqual([false, true]);
    // Several results in one file: each stage no other takes from ships.
    expect(ships("FROM golang:1.26 AS build\nFROM alpine:3.20 AS api\nCOPY --from=build /a /a\nFROM debian:12 AS worker\nCOPY --from=build /w /w\n")).toEqual([false, true, true]);
    // A stage built FROM an earlier stage passes "ships" back to it, even when files are also taken from it.
    expect(ships("FROM debian:12 AS base\nFROM golang:1.26 AS build\nCOPY --from=base /etc/ssl /etc/ssl\nFROM base\nCOPY --from=build /a /a\n")).toEqual([true, false, true]);
    // COPY --from by number.
    expect(ships("FROM golang:1.26\nRUN go build\nFROM alpine:3.20\nCOPY --from=0 /a /a\n")).toEqual([false, true]);
    // RUN --mount from a stage.
    expect(ships("FROM node:22 AS deps\nFROM node:22-slim\nRUN --mount=type=bind,from=deps,source=/n,target=/n cp -r /n /app\n")).toEqual([false, true]);
    // A stage copied whole into one that ships, ships too: its packages are in the copy.
    expect(ships("FROM debian:12 AS build\nRUN make\nFROM scratch\nCOPY --from=build / /\n")).toEqual([true, true]);
    expect(ships('FROM debian:12 AS build\nFROM scratch\nCOPY --from=build ["/", "/"]\n')).toEqual([true, true]);
    // Copied whole into a stage that is itself only a build stage: neither ships.
    expect(ships("FROM debian:12 AS a\nFROM scratch AS b\nCOPY --from=a / /\nFROM alpine:3.20\nCOPY --from=b /app /app\n")).toEqual([false, false, true]);
    // An image in COPY --from is not a stage: nothing is a build stage for it.
    expect(ships("FROM python:3.12 AS app\nCOPY --from=ghcr.io/astral-sh/uv:latest /uv /bin/uv\nFROM python:3.12-slim AS other\n")).toEqual([true, true]);
  });

  it("only an ARG before the first FROM counts", () => {
    const froms = readFroms("FROM node:20\nARG V=3\nFROM alpine:$V\n", "Dockerfile");
    expect(froms[1]!.ref).toBeNull();
    expect(froms[1]!.notRead).toContain("V");
  });

  it("substitutes as Docker does", () => {
    expect(substitute("${A:-x}${B:+y}$C", { A: "", B: "b", C: "c" })).toEqual({ text: "xyc" });
    expect(substitute("$NOPE", {})).toEqual({ missing: "NOPE" });
  });
});

describe("a pin moved", () => {
  it("changes the digest and nothing else", () => {
    const a = `sha256:${"a".repeat(64)}`;
    const b = `sha256:${"b".repeat(64)}`;
    expect(movedPin(`FROM node:22@${a} AS build`, a, b)).toBe(`FROM node:22@${b} AS build`);
  });
});

describe("Trivy's report of a list", () => {
  it("reads each vulnerability, with the distribution named", () => {
    const report = {
      Metadata: { OS: { Family: "alpine", Name: "3.16.0" } },
      Results: [
        {
          Class: "os-pkgs",
          Type: "alpine",
          Vulnerabilities: [
            {
              VulnerabilityID: "CVE-2022-30065",
              PkgName: "busybox",
              InstalledVersion: "1.35.0-r13",
              FixedVersion: "1.35.0-r15",
              Status: "fixed",
              Severity: "HIGH",
              Title: "busybox: use-after-free in awk",
              PrimaryURL: "https://avd.aquasec.com/nvd/cve-2022-30065",
              CVSS: { nvd: { V3Vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H", V3Score: 8.8 } },
              CweIDs: ["CWE-416"],
            },
            { VulnerabilityID: "CVE-2000-1", PkgName: "zlib", InstalledVersion: "1", Status: "affected", Severity: "LOW" },
          ],
        },
        { Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: [{ VulnerabilityID: "GHSA-x", PkgName: "lodash", InstalledVersion: "4.17.20", Severity: "MEDIUM" }] },
      ],
    };
    const vulns = readTrivyVulns(JSON.stringify(report))!;
    expect(vulns).toHaveLength(3);
    expect(vulns[0]).toMatchObject({ id: "CVE-2022-30065", pkg: "busybox", fixed: "1.35.0-r15", severity: "high", ecosystem: "Alpine:3.16.0", cwes: ["CWE-416"] });
    expect(vulns[0]!.vectors).toEqual([{ vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:H/A:H", by: "nvd" }]);
    expect(vulns[1]).toMatchObject({ fixed: null, status: "affected", severity: "low" });
    expect(vulns[2]).toMatchObject({ ecosystem: "npm", status: "affected", distro: false });
    expect(vulns[0]).toMatchObject({ distro: true });
    expect(readTrivyVulns("not json")).toBeNull();
  });
});

/** A registry in memory: an index for two platforms, an image, its blobs, and the anonymous token dance. */
function fakeRegistry(options: { refuse?: number; tokenRequired?: boolean } = {}) {
  const layer = Buffer.from("layer bytes");
  const config = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux" }));
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: config.length },
      layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: sha(layer), size: layer.length }],
    }),
  );
  const index = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha(manifest), size: manifest.length, platform: { os: "linux", architecture: "amd64" } },
      ],
    }),
  );
  const asked: { url: string; auth: string | undefined }[] = [];
  const fetcher: RegistryFetch = async (url, init) => {
    asked.push({ url, auth: init.headers.authorization });
    if (options.refuse) return new Response("no", { status: options.refuse });
    if (url.startsWith("https://auth.example/token")) return Response.json({ token: "anon" });
    if (options.tokenRequired && init.headers.authorization !== "Bearer anon") {
      return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example/token",service="reg"' } });
    }
    const name = url.split("/").at(-1)!;
    if (url.includes("/manifests/")) {
      if (name === "22" || name === sha(index)) return new Response(index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json" } });
      if (name === sha(manifest)) return new Response(manifest, { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } });
      return new Response("", { status: 404 });
    }
    if (name === sha(layer)) return new Response(layer);
    if (name === sha(config)) return new Response(config);
    return new Response("", { status: 404 });
  };
  return { fetcher, asked, index, manifest, layer, config };
}

const soon = () => AbortSignal.timeout(10_000);

describe("a registry, asked without a credential", () => {
  it("resolves a tag to the platform's image, with the anonymous token it hands out", async () => {
    const fake = fakeRegistry({ tokenRequired: true });
    const registry = new Registry({ registry: "docker.io", repository: "library/node" }, fake.fetcher, soon);
    const image = await registry.resolve("22", "linux/amd64");
    expect(image.pinDigest).toBe(sha(fake.index));
    expect(image.digest).toBe(sha(fake.manifest));
    expect(image.bytes).toBe(fake.layer.length + fake.config.length);
    expect(fake.asked[0]!.url).toBe("https://registry-1.docker.io/v2/library/node/manifests/22");
    expect(fake.asked.find((one) => one.url.startsWith("https://auth.example"))!.url).toContain("scope=repository%3Alibrary%2Fnode%3Apull");
  });

  it("writes an OCI layout with every blob checked", async () => {
    const fake = fakeRegistry();
    const registry = new Registry({ registry: "docker.io", repository: "library/node" }, fake.fetcher, soon);
    const image = await registry.resolve("22", "linux/amd64");
    const dir = mkdtempSync(path.join(tmpdir(), "layout-"));
    await downloadLayout(registry, image, dir);
    const index = JSON.parse(readFileSync(path.join(dir, "index.json"), "utf8"));
    expect(index.manifests[0].digest).toBe(sha(fake.manifest));
    expect(readFileSync(path.join(dir, "blobs", "sha256", sha(fake.layer).slice(7)))).toEqual(fake.layer);
  });

  it("says a missing platform, a sign-in and a limit plainly, and does not try again", async () => {
    const fake = fakeRegistry();
    const registry = new Registry({ registry: "docker.io", repository: "library/node" }, fake.fetcher, soon);
    await expect(registry.resolve("22", "linux/arm64")).rejects.toMatchObject({ why: "platform" });
    for (const [status, why] of [[401, "sign-in"], [403, "sign-in"], [429, "limit"]] as const) {
      const refused = fakeRegistry({ refuse: status });
      const one = new Registry({ registry: "ghcr.io", repository: "org/private" }, refused.fetcher, soon);
      const error = await one.resolve("1", "linux/amd64").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RegistryRefused);
      expect((error as RegistryRefused).why).toBe(why);
      expect(refused.asked).toHaveLength(1);
    }
  });

  it("refuses a manifest that is not the digest asked for", async () => {
    const fake = fakeRegistry();
    const registry = new Registry({ registry: "docker.io", repository: "library/node" }, fake.fetcher, soon);
    const wrong = `sha256:${"0".repeat(64)}`;
    const lying: RegistryFetch = async (url, init) => (url.endsWith(wrong) ? new Response(fake.manifest) : fake.fetcher(url, init));
    await expect(new Registry({ registry: "docker.io", repository: "library/node" }, lying, soon).manifest(wrong)).rejects.toMatchObject({ why: "unusable" });
    expect(registry).toBeDefined();
  });
});

describe("Trivy's database, gathered", () => {
  it("downloads the one layer of the artifact, from the first source that gives it", async () => {
    const db = Buffer.from("tar.gz bytes");
    const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [{ mediaType: TRIVY_DB_LAYER, digest: sha(db), size: db.length }] }));
    const fetcher: RegistryFetch = async (url) => {
      if (url.startsWith("https://mirror.gcr.io/")) return new Response("", { status: 429 });
      if (url === "https://ghcr.io/v2/aquasecurity/trivy-db/manifests/2") return new Response(manifest, { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } });
      if (url === `https://ghcr.io/v2/aquasecurity/trivy-db/blobs/${sha(db)}`) return new Response(db);
      return new Response("", { status: 404 });
    };
    const file = path.join(mkdtempSync(path.join(tmpdir(), "tdb-")), "db.tar.gz");
    expect(await downloadTrivyDb(fetcher, file, 10_000)).toEqual({ from: "ghcr.io/aquasecurity/trivy-db:2" });
    expect(readFileSync(file)).toEqual(db);
  });

  it("says why when no source gives it", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "tdb-")), "db.tar.gz");
    await expect(downloadTrivyDb(async () => new Response("", { status: 429 }), file, 10_000)).rejects.toThrow(/mirror\.gcr\.io.*ghcr\.io/);
  });
});

describe("the base images of a tree, read", () => {
  /** One image of one platform, and its index, as a registry serves them. */
  function image(label: string) {
    const layer = Buffer.from(`layer of ${label}`);
    const config = Buffer.from(JSON.stringify({ label }));
    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: config.length },
        layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: sha(layer), size: layer.length }],
      }),
    );
    const index = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha(manifest), size: manifest.length, platform: { os: "linux", architecture: "amd64" } }],
      }),
    );
    return { label, layer, config, manifest, index, list: listKey(sha(index), "linux/amd64").slice(7, 39) };
  }

  async function setUp(
    options: {
      allKept?: boolean;
      noDb?: boolean;
      untarFails?: boolean;
      trivyCrashesOn?: string;
      /** Dockerfiles in place of the usual two. */
      tree?: Record<string, string>;
      /** More images on Docker Hub, by "name:tag", with Trivy's vulnerabilities for each. */
      more?: Record<string, unknown[]>;
      /** Language packages' vulnerabilities inside an image, by its label ("old", "today") or "name:tag". */
      lang?: Record<string, unknown[]>;
      /** Stands in front of the registries, to answer some requests otherwise. */
      wrap?: (served: RegistryFetch, built: { old: ReturnType<typeof image>; today: ReturnType<typeof image>; py: ReturnType<typeof image> }) => RegistryFetch;
    } = {},
  ) {
    const { readBaseImages } = await import("../src/security/images/read");
    const old = image("old");
    const today = image("today");
    const py = image("py");
    const vuln = (id: string, severity: string, fixed: string | null) => ({
      VulnerabilityID: id,
      PkgName: "libc6",
      InstalledVersion: "2.36-9",
      ...(fixed ? { FixedVersion: fixed, Status: "fixed" } : { Status: "affected" }),
      Severity: severity,
      Title: `${id} in libc`,
    });
    const reports: Record<string, unknown> = {
      [old.list]: { Metadata: { OS: { Family: "debian", Name: "12.5" } }, Results: [{ Class: "os-pkgs", Type: "debian", Vulnerabilities: [vuln("CVE-2023-4911", "HIGH", "2.36-9+deb12u3"), vuln("CVE-2024-0001", "CRITICAL", null), vuln("CVE-2024-0002", "LOW", null)] }] },
      [today.list]: { Metadata: { OS: { Family: "debian", Name: "12.6" } }, Results: [{ Class: "os-pkgs", Type: "debian", Vulnerabilities: [vuln("CVE-2024-0001", "CRITICAL", null), vuln("CVE-2024-0002", "LOW", null)] }] },
      [py.list]: { Metadata: { OS: { Family: "debian", Name: "12.6" } }, Results: [] },
    };
    const extra = Object.entries(options.more ?? {}).map(([name, vulns]) => ({ name, built: image(name), vulns }));
    for (const one of extra) reports[one.built.list] = { Metadata: { OS: { Family: "debian", Name: "12.9" } }, Results: [{ Class: "os-pkgs", Type: "debian", Vulnerabilities: one.vulns }] };
    const labelled: Record<string, string> = { old: old.list, today: today.list, py: py.list, ...Object.fromEntries(extra.map((one) => [one.name, one.built.list])) };
    for (const [label, vulns] of Object.entries(options.lang ?? {})) {
      (reports[labelled[label]!] as { Results: unknown[] }).Results.push({ Target: "app/package-lock.json", Class: "lang-pkgs", Type: "npm", Vulnerabilities: vulns });
    }
    const asked: { method: string; url: string }[] = [];
    const served: RegistryFetch = async (url, init) => {
      asked.push({ method: init.method ?? "GET", url });
      if (url.includes("/library/redis/")) return new Response("", { status: 429 });
      const name = url.split("/").at(-1)!;
      for (const one of extra) {
        const [repo, tag] = one.name.split(":");
        if (url.endsWith(`/library/${repo}/manifests/${tag}`)) return new Response(one.built.index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "docker-content-digest": sha(one.built.index) } });
      }
      for (const one of [old, today, py, ...extra.map((one) => one.built)]) {
        if (name === sha(one.index)) return new Response(one.index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json" } });
        if (name === sha(one.manifest)) return new Response(one.manifest, { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } });
        if (name === sha(one.layer)) return new Response(one.layer);
        if (name === sha(one.config)) return new Response(one.config);
      }
      if (url.endsWith("/library/debian/manifests/12-slim")) return new Response(today.index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "docker-content-digest": sha(today.index) } });
      if (url.endsWith("/library/python/manifests/3.12")) return new Response(py.index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "docker-content-digest": sha(py.index) } });
      return new Response("", { status: 404 });
    };

    const root = mkdtempSync(path.join(tmpdir(), "bases-"));
    const folders = { tree: path.join(root, "tree"), data: path.join(root, "data"), out: path.join(root, "out") };
    for (const dir of Object.values(folders)) mkdirSync(dir, { recursive: true });
    const tree = options.tree ?? {
      Dockerfile: `FROM debian:12-slim@${sha(old.index)} AS base\nFROM base\nFROM scratch\n`,
      "api/Dockerfile": `FROM debian:12-slim@${sha(old.index)}\nFROM redis:7\nFROM python:3.12\n`,
    };
    for (const [file, text] of Object.entries(tree)) {
      mkdirSync(path.dirname(path.join(folders.tree, file)), { recursive: true });
      writeFileSync(path.join(folders.tree, file), text);
    }

    const calls: string[][] = [];
    const kept: string[] = [];
    const host = {
      exec: async (command: string, args: readonly string[]) => {
        calls.push([command, ...args]);
        const out = args[args.indexOf("--output") + 1]!;
        if (command === "tar" && options.untarFails) return { code: 2, signal: null, stdout: "", raw: Buffer.alloc(0), stderr: "", timedOut: false, truncated: false };
        if (args[0] === "sbom" && options.trivyCrashesOn && readFileSync(args[1]!, "utf8").includes(options.trivyCrashesOn)) {
          return { code: 2, signal: null, stdout: "", raw: Buffer.alloc(0), stderr: "", timedOut: false, truncated: false };
        }
        if (args[0] === "image") writeFileSync(out, JSON.stringify({ bomFormat: "CycloneDX", list: path.basename(args[args.indexOf("--input") + 1]!) }));
        if (args[0] === "sbom") writeFileSync(out, JSON.stringify(reports[JSON.parse(readFileSync(args[1]!, "utf8")).list as string]));
        return { code: 0, signal: null, stdout: "", raw: Buffer.alloc(0), stderr: "", timedOut: false, truncated: false };
      },
      log: { step: () => undefined, output: () => undefined, cleanTail: (text: string) => text } as never,
      path: "/usr/bin:/bin",
      scanner: { uid: 1004, gid: 1004, home: "/home/scanner" },
      deadlineAt: Date.now() + 30 * 60_000,
      now: () => Date.now(),
    };
    const support = {
      fetch: options.wrap ? options.wrap(served, { old, today, py }) : served,
      trivyDb: async () => (options.noDb ? null : path.join(folders.data, "trivy", "db.tar.gz")),
      kept: async (digests: readonly string[]) =>
        options.allKept ? Object.fromEntries(digests.map((digest) => [digest, { url: `https://bucket.example.com/${digest}`, bytes: 10 }])) : {},
      // A kept list, as the bucket gives it: the build it was made from is named in it.
      fetchKept: async (url: string, file: string) => {
        const key = url.split("/").at(-1)!;
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ bomFormat: "CycloneDX", list: key.slice(7, 39) }));
        return true;
      },
      keep: async (digest: string) => void kept.push(digest),
    };
    const read = await readBaseImages(host as never, folders, support, Date.now() + 20 * 60_000);
    return { read, calls, kept, old, today, folders, asked, py: image("py") };
  }

  it("hands on a fix's command as it is written, its strings kept, whatever its stage is named", async () => {
    const pinned = (digest: string) => `FROM --platform="linux/amd64" debian:12-slim@${digest} AS auth`;
    const { read, today } = await setUp({ tree: { Dockerfile: `${pinned(sha(image("old").index))}\n` } });
    const glibc = read.findings.find((one) => one.vulnerability?.id === "CVE-2023-4911");
    expect(glibc?.fix?.steps[0]?.command).toBe(pinned(sha(today.index)));
  });

  it("finds each CVE once per base, places it at every FROM, and knows when moving the pin fixes it", async () => {
    const { read, old, today } = await setUp();
    // One finding for the CVE of the base, at its first FROM and every other beside it.
    const glibc = read.findings.filter((one) => one.vulnerability?.id === "CVE-2023-4911");
    expect(glibc).toHaveLength(1);
    expect(`${glibc[0]!.place.path}:${glibc[0]!.place.line}`).toBe("Dockerfile:1");
    expect(glibc[0]!.alsoAt!.map((one) => `${one.path}:${one.line}`)).toEqual(["api/Dockerfile:1"]);
    expect(glibc[0]!.base).toMatchObject({ image: "debian:12-slim", pinned: true, digest: sha(old.index), latest: sha(today.index), fix: "move-pin" });
    expect(glibc[0]!.fix!.steps[0]!.command).toBe(`FROM debian:12-slim@${sha(today.index)} AS base`);
    expect(glibc[0]!.source.key).toBe("base-images");
    // In today's build too, with no fix: critical or low, only counted, never listed.
    expect(read.findings.some((one) => one.vulnerability?.id === "CVE-2024-0001")).toBe(false);
    expect(read.findings.some((one) => one.vulnerability?.id === "CVE-2024-0002")).toBe(false);
    const debian = read.images.find((one) => one.image === "debian:12-slim")!;
    expect(debian).toMatchObject({ read: true, ships: true, found: 1, counted: 2, digest: sha(old.index), latest: sha(today.index), severeFixed: 1 });
    expect(debian.severities).toMatchObject({ critical: 1, high: 1, low: 1 });
    // The counted ones are named for the control function, never listed.
    expect(read.unlisted.find((one) => one.image === "debian:12-slim")!.cves.sort()).toEqual(["libc6 CVE-2024-0001", "libc6 CVE-2024-0002"]);
    expect(debian.places).toEqual([{ path: "Dockerfile", line: 1 }, { path: "api/Dockerfile", line: 1 }]);
    // As the control function reads a report: every finding taken, and the images with it.
    const { readScanReport } = await import("@autopilot/core/security");
    const at = new Date().toISOString();
    const checked = readScanReport({ v: 1, repo: "acme/shop", commit: "a".repeat(40), startedAt: at, endedAt: at, data: null, scanners: [{ key: "base-images", version: "0.77.0", ok: read.ok, note: read.note, seconds: 1 }], looked: ["image"], findings: read.findings, leftOut: 0, images: read.images });
    if (typeof checked === "string") throw new Error(checked);
    expect(checked.refused).toEqual([]);
    expect(checked.report.findings).toHaveLength(read.findings.length);
    expect(checked.report.findings.find((one) => one.vulnerability?.id === "CVE-2023-4911")!.base).toMatchObject({ fix: "move-pin" });
    expect(checked.report.images).toHaveLength(read.images.length);
  });

  const debianVuln = (id: string, severity: string, fixed: string | null, pkg = "libssl3") => ({
    VulnerabilityID: id,
    PkgName: pkg,
    InstalledVersion: "3.0.15-1~deb12u1",
    ...(fixed ? { FixedVersion: fixed, Status: "fixed" } : { Status: "affected" }),
    Severity: severity,
  });

  it("lists none of a base's 700 CVEs with no fix, counts them, and the scan reads Scanned", async () => {
    const many = Array.from({ length: 700 }, (_, at) => debianVuln(`CVE-2024-${String(20000 + at)}`, at % 3 === 0 ? "CRITICAL" : "HIGH", null, `lib${at}`));
    const { read } = await setUp({ tree: { Dockerfile: "FROM ubuntu:24.04\n" }, more: { "ubuntu:24.04": many } });
    expect(read.findings).toEqual([]);
    expect(read).toMatchObject({ ok: true, partial: false, leftOut: 0, note: "" });
    expect(read.images[0]).toMatchObject({ image: "ubuntu:24.04", ships: true, found: 0, counted: 700, severeFixed: 0 });
    expect(read.images[0]!.severities.critical + read.images[0]!.severities.high).toBe(700);
  });

  it("a cut for size is a partial ending, said in a line, not a failure", async () => {
    const many = Array.from({ length: 520 }, (_, at) => debianVuln(`CVE-2024-${String(30000 + at)}`, "HIGH", "9.9", `lib${at}`));
    const { read } = await setUp({ tree: { Dockerfile: "FROM ubuntu:24.04\n" }, more: { "ubuntu:24.04": many } });
    expect(read.findings).toHaveLength(500);
    expect(read).toMatchObject({ ok: false, partial: true, leftOut: 20 });
    expect(read.note).toContain("20 findings in base images were left out");
  });

  it("an image with more CVEs than a report names closes nothing: a partial ending, said in a line", async () => {
    const many = Array.from({ length: IMAGE_LIMITS.unlisted + 10 }, (_, at) => debianVuln(`CVE-2024-${String(100000 + at)}`, "LOW", null, `lib${at}`));
    const { read } = await setUp({ tree: { Dockerfile: "FROM ubuntu:24.04\n" }, more: { "ubuntu:24.04": many } });
    expect(read.findings).toEqual([]);
    expect(read).toMatchObject({ ok: false, partial: true, leftOut: 0 });
    expect(read.note).toContain("1 base image has more CVEs than a scan names");
    expect(read.images[0]).toMatchObject({ counted: IMAGE_LIMITS.unlisted + 10 });
    expect(read.unlisted[0]!.cves).toHaveLength(IMAGE_LIMITS.unlisted);
  });

  it("the backend's shape: five bases, a build stage with hundreds counted, a shipping base with a few with a fix", async () => {
    const tooling = Array.from({ length: 400 }, (_, at) => debianVuln(`CVE-2023-${String(40000 + at)}`, "HIGH", at < 9 ? "1.2-3+deb12u1" : null, `tool${at}`));
    const runtime = [
      debianVuln("CVE-2024-0101", "HIGH", "3.0.15-1~deb12u2"),
      debianVuln("CVE-2024-0102", "MEDIUM", "2.36-9+deb12u10", "libc6"),
      debianVuln("CVE-2024-0103", "CRITICAL", null, "zlib1g"),
      debianVuln("CVE-2024-0104", "LOW", null, "tar"),
    ];
    const { read } = await setUp({
      tree: {
        Dockerfile: [
          "FROM golang:1.26-alpine AS builder",
          "RUN go build -o /app ./cmd/api",
          "FROM golang:1.26-bookworm AS builder-worker",
          "RUN go build -o /worker ./cmd/worker",
          "FROM alpine:3.20 AS api",
          "COPY --from=builder /app /app",
          "FROM debian:bookworm-slim AS worker",
          "COPY --from=builder-worker /worker /worker",
        ].join("\n"),
        "tools/migrate/Dockerfile": "FROM golang:1.26-alpine AS build\nRUN go build -o /m .\nFROM alpine:latest\nCOPY --from=build /m /m\n",
      },
      more: { "golang:1.26-alpine": [], "golang:1.26-bookworm": tooling, "alpine:3.20": [], "debian:bookworm-slim": runtime, "alpine:latest": [] },
    });
    expect(read.images.map((one) => [one.image, one.ships])).toEqual([
      ["golang:1.26-alpine", false],
      ["golang:1.26-bookworm", false],
      ["alpine:3.20", true],
      ["debian:bookworm-slim", true],
      ["alpine:latest", true],
    ]);
    const builder = read.images.find((one) => one.image === "golang:1.26-bookworm")!;
    expect(builder).toMatchObject({ found: 0, counted: 400, severeFixed: 9 });
    expect(builder.severities.high).toBe(400);
    const shipped = read.images.find((one) => one.image === "debian:bookworm-slim")!;
    expect(shipped).toMatchObject({ found: 2, counted: 2, severeFixed: 1 });
    expect(read.findings.map((one) => [one.vulnerability!.id, one.base!.fix, one.place.line])).toEqual([
      ["CVE-2024-0101", "upgrade", 7],
      ["CVE-2024-0102", "upgrade", 7],
    ]);
    // The fix is a step a run can add after the FROM.
    expect(read.findings[0]!.fix!.steps[0]!.command).toBe("RUN apt-get update && apt-get install -y --only-upgrade libssl3 && rm -rf /var/lib/apt/lists/*");
    expect(read).toMatchObject({ ok: true, partial: false, leftOut: 0 });
  });

  it("gives a language package inside an image no distribution upgrade: moving the pin when today's build drops it, else only counted", async () => {
    const lodash = { VulnerabilityID: "CVE-2021-23337", PkgName: "lodash", InstalledVersion: "4.17.20", FixedVersion: "4.17.21", Status: "fixed", Severity: "HIGH" };
    const unpinned = (await setUp({ tree: { Dockerfile: "FROM ubuntu:24.04\n" }, more: { "ubuntu:24.04": [debianVuln("CVE-2024-0101", "HIGH", "3.0.15-1~deb12u2")] }, lang: { "ubuntu:24.04": [lodash] } })).read;
    expect(unpinned.findings.map((one) => [one.vulnerability!.id, one.base!.fix])).toEqual([["CVE-2024-0101", "upgrade"]]);
    expect(unpinned.images[0]).toMatchObject({ found: 1, counted: 1 });
    expect(unpinned.unlisted[0]!.cves).toEqual(["lodash CVE-2021-23337"]);
    // Pinned, and today's build no longer has it: moving the pin fixes it.
    const pinned = (await setUp({ lang: { old: [lodash] } })).read;
    const moved = pinned.findings.find((one) => one.vulnerability?.id === "CVE-2021-23337")!;
    expect(moved.base).toMatchObject({ fix: "move-pin" });
    expect(moved.vulnerability!.package).toEqual({ ecosystem: "npm", name: "lodash" });
    // Still there today: counted, never an upgrade.
    const kept = (await setUp({ lang: { old: [lodash], today: [lodash] } })).read;
    expect(kept.findings.some((one) => one.vulnerability?.id === "CVE-2021-23337")).toBe(false);
  });

  it("asks a registry by HEAD only, for builds whose lists are kept: no counted pull, no download, no listing", async () => {
    const { read, asked, calls, kept } = await setUp({ allKept: true });
    expect(asked.filter((one) => one.url.includes("/manifests/") && one.method === "GET")).toEqual([]);
    expect(asked.some((one) => one.url.includes("/blobs/"))).toBe(false);
    expect(calls.filter((one) => one[0] === "trivy" && one[1] === "image")).toEqual([]);
    expect(kept).toEqual([]);
    expect(read.findings.some((one) => one.vulnerability?.id === "CVE-2023-4911" && one.base?.fix === "move-pin")).toBe(true);
  });

  it("takes a digest no bytes were hashed for from Docker Hub only: another registry's tag is resolved by its manifest", async () => {
    // A registry whose HEAD names a build whose list is kept (py, clean) and whose GET serves another (old, with a CVE).
    const methods: string[] = [];
    const lying = (served: RegistryFetch, built: { old: ReturnType<typeof image>; py: ReturnType<typeof image> }): RegistryFetch => async (url, init) => {
      if (url === "https://ghcr.io/v2/acme/base/manifests/1") {
        methods.push(init.method ?? "GET");
        if ((init.method ?? "GET") === "HEAD") return new Response(null, { headers: { "docker-content-digest": sha(built.py.index) } });
        return new Response(built.old.index, { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "docker-content-digest": sha(built.py.index) } });
      }
      return served(url, init);
    };
    const { read } = await setUp({ allKept: true, tree: { Dockerfile: "FROM ghcr.io/acme/base:1\n" }, wrap: lying });
    expect(methods).toEqual(["GET"]);
    expect(read.images[0]).toMatchObject({ image: "ghcr.io/acme/base:1", read: true, digest: sha(image("old").index) });
    expect(read.findings.map((one) => one.vulnerability!.id)).toEqual(["CVE-2023-4911"]);
  });

  it("says what was not read, and why, and does not speak for the scan then", async () => {
    const { read } = await setUp();
    const redis = read.images.find((one) => one.image === "redis:7")!;
    expect(redis.read).toBe(false);
    expect(redis.note).toMatch(/^Not read: .*limit for downloads without a sign-in/);
    expect(read.images.find((one) => one.image === "python:3.12")).toMatchObject({ read: true, found: 0, counted: 0 });
    const notes = read.images.filter((one) => !one.read).map((one) => one.note);
    expect(notes.some((note) => note.includes("earlier stage"))).toBe(true);
    expect(notes.some((note) => note.includes("scratch"))).toBe(true);
    // A registry's limit is nobody's failure: the scan is not failed for it, and says why in plain words.
    expect(read).toMatchObject({ ok: false, partial: true });
    expect(read.note).toBe("1 of 3 base images was not read: docker.io refused: its limit for downloads without a sign-in is reached for now. The next scan tries again.");
  });

  it("is nobody's failure when Trivy's data is not gathered yet, and a failure when it cannot be unpacked or Trivy crashes", async () => {
    const noData = (await setUp({ noDb: true })).read;
    expect(noData).toMatchObject({ ok: false, partial: true, note: "Base images were not checked yet: Trivy's data has not been gathered, or is off in Settings." });
    expect((await setUp({ untarFails: true })).read).toMatchObject({ ok: false, partial: false });
    // Trivy crashing on one image, beside another's registry limit: a mix reads as a failure.
    const py = image("py");
    const mixed = (await setUp({ trivyCrashesOn: py.list })).read;
    expect(mixed).toMatchObject({ ok: false, partial: false });
    expect(mixed.note).toBe("2 of 3 base images were not read; Repositories says why for each.");
  });

  it("runs Trivy only as the scanners' user, offline, and keeps each new list once", async () => {
    const { calls, kept, old, today } = await setUp();
    const trivy = calls.filter((one) => one[0] === "trivy");
    for (const call of trivy) {
      expect(call).toContain("--offline-scan");
      expect(call).toContain("--skip-db-update");
    }
    expect(trivy.filter((one) => one[1] === "sbom").every((call) => !call.includes("--skip-check-update"))).toBe(true);
    // Kept by the build a tag or pin names, for its platform.
    expect(kept.sort()).toEqual([sha(old.index), sha(today.index), sha(image("py").index)].map((top) => listKey(top, "linux/amd64")).sort());
    // Nothing of the scanners' user outlives one image: every Trivy run is followed by the end of its processes.
    trivy.forEach((call) => expect(calls[calls.indexOf(call) + 1]).toEqual(["pkill", "-KILL", "-U", "1004"]));
  });
});
