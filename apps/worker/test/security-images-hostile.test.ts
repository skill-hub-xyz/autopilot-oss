import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE_IMAGES, OSV, type ReportedFinding } from "@autopilot/core/security";
import { withMatches, IMAGES_ON_OLDER_DATA } from "../src/modes/scan";
import { readFroms } from "../src/security/images/from";
import { NotPublic, isPublicAddress, makePublicFetch, publicUrl, readBounded, type RegistryFetch } from "../src/security/images/public-fetch";
import { readTrivyVulns } from "../src/security/images/read";
import { NOT_PUBLIC, Registry, RegistryRefused } from "../src/security/images/registry";

/**
 * What a hostile repository or registry can try against the image reader: send it into the
 * private network, stream without end, name packages in markdown, hide a FROM in a heredoc.
 */

const soon = () => AbortSignal.timeout(10_000);
const sha = (bytes: Buffer | string): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("only public addresses are asked", () => {
  it("refuses, before any lookup, anything but https on 443 to a DNS name with a dot", () => {
    for (const url of [
      "http://registry.example.com/v2/",
      "https://registry.example.com:8443/v2/",
      "https://10.0.1.5/v2/",
      "https://169.254.169.254/latest/",
      "https://[::1]/v2/",
      "https://[fd00:ec2::254]/v2/",
      "https://intra/v2/",
      "https://intra:8443/v2/",
      "https://localhost/v2/",
      "https://registry.localhost/v2/",
      "https://printer.local/v2/",
      "https://metadata.google.internal/v2/",
      "https://2130706433/v2/",
      "https://0x7f.0.0.1/v2/",
      "https://user:pass@registry.example.com/v2/",
    ]) {
      expect(publicUrl(url), url).toBeNull();
    }
    expect(publicUrl("https://registry-1.docker.io/v2/library/node/manifests/22")).not.toBeNull();
    expect(publicUrl("https://ghcr.io:443/v2/")).not.toBeNull();
  });

  it("knows a public address from every kind that is not", () => {
    const notPublic = [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
      "224.0.0.1", "255.255.255.255", "198.18.0.1",
      "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
      "::ffff:10.0.0.1", "::ffff:169.254.169.254", "::ffff:a00:1", "::ffff:127.0.0.1", "64:ff9b::a9fe:a9fe", "2002:a00:1::1",
      "not an address",
    ];
    for (const address of notPublic) expect(isPublicAddress(address), address).toBe(false);
    for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(address), address).toBe(true);
  });

  it("refuses at connect time a name that resolves to a private address, or to a public and a private one", async () => {
    for (const addresses of [[{ address: "10.0.0.5", family: 4 }], [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }], [{ address: "::ffff:192.168.0.1", family: 6 }]]) {
      const asked = makePublicFetch({ lookup: async () => addresses });
      await expect(asked("https://registry.example.com/v2/", { headers: {}, signal: soon() })).rejects.toBeInstanceOf(NotPublic);
    }
  });

  it("is said as one plain reason: the registry is not a public address", async () => {
    const lookup = async () => [{ address: "10.0.0.5", family: 4 }];
    const registry = new Registry({ registry: "intra.corp.example", repository: "x" }, makePublicFetch({ lookup }), soon);
    const error = await registry.resolve("1", "linux/amd64").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RegistryRefused);
    expect((error as RegistryRefused).why).toBe("private");
    expect((error as Error).message).toBe(NOT_PUBLIC);
    // An IP literal or a one-word name is refused with no request at all.
    for (const host of ["10.0.1.5", "intra:8443", "169.254.169.254:443"]) {
      let asked = 0;
      const counting: RegistryFetch = async () => {
        asked++;
        return new Response("");
      };
      const one = new Registry({ registry: host, repository: "x" }, counting, soon);
      await expect(one.resolve("1", "linux/amd64")).rejects.toMatchObject({ why: "private" });
      expect(asked).toBe(0);
    }
  });

  it("follows no token realm or redirect to an address that is not public, and gives the token only to the registry", async () => {
    const manifestBody = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: sha("c"), size: 1 }, layers: [] }));
    // A realm inside the network.
    const realmed: RegistryFetch = async () => new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://10.0.0.7/token",service="x"' } });
    await expect(new Registry({ registry: "registry.example.com", repository: "x" }, realmed, soon).manifest("1")).rejects.toMatchObject({ why: "private" });
    // A redirect inside the network, and the token never following a redirect.
    const seen: { url: string; auth?: string }[] = [];
    const redirecting: RegistryFetch = async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      if (url === "https://auth.example.com/token?service=x&scope=repository%3Ax%3Apull") return Response.json({ token: "anon" });
      if (init.headers.authorization !== "Bearer anon") return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token",service="x"' } });
      if (url.includes("/manifests/")) return new Response(manifestBody);
      return new Response("", { status: 307, headers: { location: url.endsWith("a") ? "https://192.168.0.9/blob" : "https://storage.example.net/blob" } });
    };
    const registry = new Registry({ registry: "registry.example.com", repository: "x" }, redirecting, soon);
    await registry.manifest("1");
    const dir = mkdtempSync(path.join(tmpdir(), "redir-"));
    await expect(registry.blob({ digest: `sha256:${"a".repeat(64)}`, size: 1, mediaType: "" }, path.join(dir, "a"))).rejects.toMatchObject({ why: "private" });
    await registry.blob({ digest: `sha256:${"b".repeat(64)}`, size: 1, mediaType: "" }, path.join(dir, "b")).catch(() => undefined);
    const storage = seen.filter((one) => one.url.startsWith("https://storage.example.net/"));
    expect(storage.length).toBeGreaterThan(0);
    expect(storage.every((one) => one.auth === undefined)).toBe(true);
    expect(seen.filter((one) => one.auth !== undefined).every((one) => new URL(one.url).hostname === "registry.example.com")).toBe(true);
    expect(seen.some((one) => one.url.includes("192.168."))).toBe(false);
  });
});

/** A stand-in registry over TLS on this machine, its certificate made by openssl for the test. */
function selfSigned(): { key: string; cert: string } | null {
  try {
    const dir = mkdtempSync(path.join(tmpdir(), "tls-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=registry.example.com",
      "-addext", "subjectAltName=DNS:registry.example.com", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"),
    ], { stdio: "ignore" });
    return { key: readFileSync(path.join(dir, "key.pem"), "utf8"), cert: readFileSync(path.join(dir, "cert.pem"), "utf8") };
  } catch {
    return null;
  }
}

const tls = selfSigned();

describe.skipIf(tls === null)("the same dispatcher, on the happy path (skipped where openssl cannot make a certificate)", () => {
  let server: Server;
  let port = 0;
  const heard: { method: string; url: string; host: string }[] = [];
  beforeAll(async () => {
    server = createServer({ key: tls!.key, cert: tls!.cert }, (request, answer) => {
      heard.push({ method: request.method ?? "", url: request.url ?? "", host: request.headers.host ?? "" });
      if (request.url === "/v2/library/node/manifests/22") {
        answer.writeHead(200, { "docker-content-digest": `sha256:${"c".repeat(64)}`, "content-type": "application/vnd.oci.image.index.v1+json" });
        answer.end(request.method === "HEAD" ? undefined : "{}");
        return;
      }
      if (request.url === "/endless") {
        answer.writeHead(200);
        const chunk = Buffer.alloc(64 * 1024, 120);
        const pump = () => {
          while (answer.write(chunk));
          answer.once("drain", pump);
        };
        answer.on("close", () => answer.removeAllListeners("drain"));
        pump();
        return;
      }
      answer.writeHead(404);
      answer.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const fetcher = () =>
    makePublicFetch({ lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowed: (address) => address === "127.0.0.1", connectPort: port, ca: tls!.cert });

  it("asks by HEAD and reads the digest, and the address it connected to was the one checked", async () => {
    const registry = new Registry({ registry: "registry.example.com", repository: "library/node" }, fetcher(), soon);
    expect(await registry.head("22")).toBe(`sha256:${"c".repeat(64)}`);
    expect(heard.at(-1)).toMatchObject({ method: "HEAD", host: "registry.example.com" });
  });

  it("stops reading a body that never ends at its limit", async () => {
    const answer = await fetcher()("https://registry.example.com/endless", { headers: {}, signal: soon() });
    expect(await readBounded(answer, 1_000_000)).toBeNull();
  });

  it("the same dispatcher refuses the same server once its address is not allowed", async () => {
    const refusing = makePublicFetch({ lookup: async () => [{ address: "127.0.0.1", family: 4 }], connectPort: port, ca: tls!.cert });
    await expect(refusing("https://registry.example.com/v2/library/node/manifests/22", { headers: {}, signal: soon() })).rejects.toBeInstanceOf(NotPublic);
  });
});

/** A body that never ends, and how much of it was pulled. */
function endless(): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const chunk = new Uint8Array(64 * 1024).fill(120);
  return {
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.length;
        controller.enqueue(chunk);
      },
    }),
    pulled: () => pulled,
  };
}

describe("a registry's answers are read up to a limit", () => {
  it("stops reading a manifest that never ends at 4 MB", async () => {
    const stream = endless();
    const registry = new Registry({ registry: "registry.example.com", repository: "x" }, async () => new Response(stream.body), soon);
    await expect(registry.manifest("1")).rejects.toMatchObject({ why: "unusable" });
    expect(stream.pulled()).toBeLessThan(5_000_000);
  });

  it("stops reading a token answer that never ends at 64 KB", async () => {
    const stream = endless();
    const fetcher: RegistryFetch = async (url) =>
      url.startsWith("https://auth.example.com/")
        ? new Response(stream.body)
        : new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token"' } });
    await expect(new Registry({ registry: "registry.example.com", repository: "x" }, fetcher, soon).manifest("1")).rejects.toMatchObject({ why: "sign-in" });
    expect(stream.pulled()).toBeLessThan(200_000);
  });

  it("refuses at once a body whose declared length is over the limit", async () => {
    const stream = endless();
    expect(await readBounded(new Response(stream.body, { headers: { "content-length": "999999999" } }), 1_000)).toBeNull();
    expect(stream.pulled()).toBeLessThan(200_000);
  });
});

describe("what an image says of its packages", () => {
  it("is held to safe characters: markdown, HTML and mentions do not pass", () => {
    const vuln = (PkgName: string, InstalledVersion: string, FixedVersion = "") => ({ VulnerabilityID: "CVE-2024-1", PkgName, InstalledVersion, FixedVersion, Severity: "HIGH" });
    const report = {
      Metadata: { OS: { Family: "debian", Name: "12 [x](https://evil.example)" } },
      Results: [
        {
          Class: "os-pkgs",
          Vulnerabilities: [
            vuln("[x](http://evil.example)", "1.0"),
            vuln("<script>alert(1)</script>", "1.0"),
            vuln("@someone", "1.0"),
            vuln("libc6", "2.36 `rm -rf`", "<b>2</b>"),
            vuln("@types/node", "20.1.0", "20.2.0"),
          ],
        },
      ],
    };
    const read = readTrivyVulns(JSON.stringify(report))!;
    expect(read.map((one) => one.pkg)).toEqual(["unreadable-name", "unreadable-name", "unreadable-name", "libc6", "@types/node"]);
    expect(read[3]).toMatchObject({ installed: "", fixed: null });
    expect(read[4]).toMatchObject({ installed: "20.1.0", fixed: "20.2.0" });
    expect(read.every((one) => one.ecosystem === "unknown")).toBe(true);
  });
});

describe("a heredoc in a Dockerfile", () => {
  it("is the instruction's text: a line of it that starts with FROM is no FROM", () => {
    const source = ["FROM alpine:3.19", "RUN <<EOF", "FROM evil.example.com/x", "echo hi", "EOF", "COPY <<-'CONF' /etc/x", "  FROM another", "  CONF", "FROM python:3.12"].join("\n");
    expect(readFroms(source, "Dockerfile").map((one) => one.ref?.shown)).toEqual(["alpine:3.19", "python:3.12"]);
  });
});

describe("matching again when the data changed under the scan", () => {
  it("hands in the base images' findings, and they no longer speak for the scan", () => {
    const image = { kind: "image", source: { key: BASE_IMAGES } } as unknown as ReportedFinding;
    const dependency = { kind: "dependency", source: { key: OSV } } as unknown as ReportedFinding;
    const scanned = {
      scanners: [
        { key: OSV, version: "a", ok: true, note: "", seconds: 1 },
        { key: BASE_IMAGES, version: "0.77.0", ok: true, note: "", seconds: 1 },
      ],
      looked: ["dependency", "image"],
      findings: [dependency, image],
      leftOut: 0,
      inventory: null,
      data: "old",
      images: [],
    } as Parameters<typeof withMatches>[0];
    const again = withMatches(scanned, { key: OSV, version: "b", ok: true, note: "", seconds: 1 }, [], "new");
    expect(again.findings).toEqual([image]);
    expect(again.scanners.find((one) => one.key === BASE_IMAGES)).toMatchObject({ ok: false, partial: true, note: IMAGES_ON_OLDER_DATA });
    expect(again.looked).not.toContain("image");
    expect(again.data).toBe("new");
  });
});
