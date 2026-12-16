/**
 * How the worker reaches an MCP server: public addresses only, checked as each connection is
 * made, and TLS for the server's name. Nothing here leaves the machine: names resolve through
 * stand-in resolvers, and the only listener is on 127.0.0.1.
 */
import type { LookupAddress } from "node:dns";
import { Agent } from "node:https";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { checkedLookup, isPublicAddress, makePublicFetch, publicFetch, type Resolve } from "../src/public-fetch";

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/**
 * A listener on a loopback address that counts its connections, keeps what each sends first,
 * and then hangs up.
 */
async function listener(
  host = "127.0.0.1",
  port = 0,
): Promise<{ port: number; hellos: Buffer[]; connections: () => number }> {
  const hellos: Buffer[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.once("data", (chunk) => {
      hellos.push(chunk);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host, ipv6Only: host.includes(":") }, () => resolve());
  });
  closing.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as AddressInfo).port, hellos, connections: () => connections };
}

const resolving =
  (...addresses: LookupAddress[]): Resolve =>
  (_hostname, done) =>
    done(null, addresses);

const causeOf = (error: unknown) => (error as { cause?: { code?: string; message?: string } }).cause;

describe("the addresses a worker connects to", () => {
  it("are public ones only", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "52.94.236.248",
      "2606:4700:4700::1111",
      "2a00:1450:4001:82a::200e",
      // NAT64 of 8.8.8.8: reached through the gateway, and public.
      "64:ff9b::808:808",
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
    for (const address of [
      "127.0.0.1",
      "127.255.255.254",
      "0.0.0.0",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "100.64.0.1",
      // Instance metadata, and the ECS task's credentials.
      "169.254.169.254",
      "169.254.170.2",
      "192.0.2.10",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:10.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:8.8.8.8",
      "64:ff9b::a00:5",
      "64:ff9b::a9fe:a9fe",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "2002:a00:1::1",
      "not an address",
      "",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
});

describe("the lookup for a connection", () => {
  const lookUp = (resolve: Resolve, options: { all?: boolean; family?: number }) =>
    new Promise<{ error: NodeJS.ErrnoException | null; address: unknown; family?: number }>((done) =>
      checkedLookup(resolve)("mcp.example.com", options, (error, address, family) => done({ error, address, family })),
    );

  it("drops every address that is not public, and gives the rest", async () => {
    const mixed = resolving(
      { address: "10.0.0.5", family: 4 },
      { address: "8.8.8.8", family: 4 },
      { address: "fd00:ec2::254", family: 6 },
      { address: "2606:4700:4700::1111", family: 6 },
    );
    expect(await lookUp(mixed, { all: true })).toEqual({
      error: null,
      address: [
        { address: "8.8.8.8", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
      ],
      family: undefined,
    });
    expect(await lookUp(mixed, {})).toEqual({ error: null, address: "8.8.8.8", family: 4 });
    expect(await lookUp(mixed, { family: 6 })).toEqual({ error: null, address: "2606:4700:4700::1111", family: 6 });
  });

  it("refuses a name with no public address left", async () => {
    const inside = resolving({ address: "169.254.170.2", family: 4 }, { address: "::1", family: 6 });
    const { error } = await lookUp(inside, { all: true });
    expect(error?.code).toBe("ENOTPUBLIC");
  });
});

describe("the fetch for MCP servers", () => {
  const agent = () => new Agent({ keepAlive: false });

  it("refuses before it connects: http, an IP that is not public, a name that points inside", async () => {
    const { port, hellos } = await listener();
    await expect(publicFetch(`http://mcp.example.com:${port}/mcp`)).rejects.toThrow("fetch failed");
    const literal = await publicFetch(`https://127.0.0.1:${port}/mcp`).catch((error: unknown) => error);
    expect(causeOf(literal)?.code).toBe("ENOTPUBLIC");
    const inside = makePublicFetch({ resolve: resolving({ address: "127.0.0.1", family: 4 }), agent: agent() });
    const named = await inside(`https://mcp.example.test:${port}/mcp`).catch((error: unknown) => error);
    expect(causeOf(named)?.code).toBe("ENOTPUBLIC");
    expect(hellos).toEqual([]);
  });

  it("connects only to the address it kept, and speaks TLS for the server's name", async () => {
    // One port on two loopback addresses: ::1 stands for an address the check drops, and
    // 127.0.0.1 for one it keeps. The name resolves to the dropped one first.
    const kept = await listener("127.0.0.1");
    const dropped = await listener("::1", kept.port);
    const reach = makePublicFetch({
      resolve: resolving({ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }),
      allowed: (address) => address === "127.0.0.1",
      agent: agent(),
    });
    await expect(reach(`https://mcp.example.test:${kept.port}/mcp`, { method: "POST", body: "{}" })).rejects.toThrow();
    // Nothing reached the address that was dropped, not even a connection.
    expect(dropped.connections()).toBe(0);
    expect(dropped.hellos).toEqual([]);
    expect(kept.connections()).toBe(1);
    expect(kept.hellos).toHaveLength(1);
    // A TLS hello (record type 22) naming the server, not the address it went to.
    expect(kept.hellos[0]?.[0]).toBe(22);
    expect(kept.hellos[0]?.includes(Buffer.from("mcp.example.test"))).toBe(true);
  });

  it("gives up when asked to, with the reason it was given", async () => {
    const reach = makePublicFetch({ resolve: () => undefined, agent: agent() });
    const signal = AbortSignal.timeout(20);
    const error = await reach("https://mcp.example.test/mcp", { signal }).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("TimeoutError");
  });
});
