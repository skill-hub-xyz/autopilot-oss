import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { Agent, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";

/**
 * How the worker reaches an MCP server: over https, and only at a public address.
 *
 * The server's name is resolved each time a connection is made, and every address it resolves
 * to that is not public is dropped: loopback, private, shared, link-local (169.254.0.0/16,
 * where EC2 and ECS keep instance metadata and the task's credentials, 169.254.170.2 among
 * them), unique-local, multicast, documentation and other special ranges. A name with no
 * public address left is refused. The connection is made to an address checked here, never
 * to one resolved again later, and TLS still checks the certificate against the server's name.
 * An address written as an IP is checked the same way before anything connects.
 *
 * It answers as fetch does, for what the MCP code asks of it, and a redirect is an error, as
 * with fetch's `redirect: "error"`: a token is never sent on to another address.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// One list for each family: a BlockList also matches an IPv4 address against IPv6 rules, as
// the IPv4-mapped address, and ::/3 below holds every one of those.
const NOT_PUBLIC_V4 = new BlockList();
const NOT_PUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared (carrier-grade NAT)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local: instance metadata, the task's credentials
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) {
  NOT_PUBLIC_V4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // Only 2000::/3 is global unicast. Below it are unspecified, loopback, IPv4-mapped and
  // NAT64 (checked by its IPv4 address first); above it unique-local, link-local, multicast.
  ["::", 3],
  ["4000::", 2],
  ["8000::", 1],
  ["2001::", 23], // protocol assignments, Teredo among them
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // documentation
] as const) {
  NOT_PUBLIC_V6.addSubnet(network, prefix, "ipv6");
}
/** NAT64's well-known prefix: an IPv4 address in IPv6, reached through a NAT64 gateway. */
const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");

/** The eight 16-bit groups of an IPv6 address. Null when it is not one. */
function groups(address: string): number[] | null {
  let host: string;
  try {
    // Written the one way URL writes it: lowercase, compressed, no IPv4 part.
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head = "", tail] = host.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array<string>(Math.max(0, fill)).fill("0"), ...right].map((part) => Number.parseInt(part, 16));
  return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? all : null;
}

/** Whether an address is one a worker may connect to an MCP server at: a public one. */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC_V4.check(address, "ipv4");
  if (family !== 6) return false;
  if (NAT64.check(address, "ipv6")) {
    const all = groups(address);
    if (!all) return false;
    const [high = 0, low = 0] = all.slice(6);
    return !NOT_PUBLIC_V4.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, "ipv4");
  }
  return !NOT_PUBLIC_V6.check(address, "ipv6");
}

/** A name's addresses. The system's resolver unless a test gives one. */
export type Resolve = (hostname: string, done: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

const systemResolve: Resolve = (hostname, done) => dnsLookup(hostname, { all: true }, done);

/** A name that resolves to no address a worker may connect to. */
function notPublic(host: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${host} has no public address`), { code: "ENOTPUBLIC" });
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A lookup for the connection: the name's addresses, the ones that are not allowed dropped. */
export function checkedLookup(resolve: Resolve = systemResolve, allowed: (address: string) => boolean = isPublicAddress) {
  return (hostname: string, options: LookupOptions, done: LookupCallback): void => {
    resolve(hostname, (error, addresses) => {
      if (error) {
        done(error, []);
        return;
      }
      const family = options.family === 4 || options.family === "IPv4" ? 4 : options.family === 6 || options.family === "IPv6" ? 6 : 0;
      const usable = addresses.filter((one) => allowed(one.address) && (family === 0 || one.family === family));
      const first = usable[0];
      if (!first) done(notPublic(hostname), []);
      else if (options.all) done(null, usable);
      else done(null, first.address, first.family);
    });
  };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);

/** What fetch would throw: a TypeError with the reason as its cause. */
const failed = (cause: unknown) => new TypeError("fetch failed", { cause });

/** A fetch that reaches public https addresses only. Tests give it a resolver and a check of their own. */
export function makePublicFetch(
  options: { resolve?: Resolve; allowed?: (address: string) => boolean; agent?: Agent } = {},
): FetchLike {
  const allowed = options.allowed ?? isPublicAddress;
  const lookup = checkedLookup(options.resolve ?? systemResolve, allowed);
  // Its own pool: every socket in it was made through the checked lookup.
  const agent = options.agent ?? new Agent({ keepAlive: true });
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(input);
      } catch (error) {
        reject(failed(error));
        return;
      }
      if (url.protocol !== "https:") {
        reject(failed(new Error("only https addresses are reached")));
        return;
      }
      // An IP is not looked up, so it is checked here.
      const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
      if (isIP(host) !== 0 && !allowed(host)) {
        reject(failed(notPublic(host)));
        return;
      }
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const body = init.body;
      if (body !== undefined && body !== null && typeof body !== "string") {
        reject(failed(new Error("only a text body is sent")));
        return;
      }
      const method = (init.method ?? "GET").toUpperCase();
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const outgoing = request(url, { method, headers, agent, lookup, signal });
      outgoing.on("response", (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (REDIRECTS.has(status) || status < 200 || status > 599) {
          incoming.destroy();
          reject(failed(new Error(REDIRECTS.has(status) ? `redirect refused (${status})` : `status ${status}`)));
          return;
        }
        const answer = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            try {
              answer.append(name, one);
            } catch {
              // A header fetch would not carry is left out.
            }
          }
        }
        const empty = NO_BODY.has(status) || method === "HEAD";
        if (empty) incoming.resume();
        const stream = empty ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(stream, { status, headers: answer }));
      });
      outgoing.on("error", (error) => reject(signal?.aborted ? signal.reason : failed(error)));
      outgoing.end(body ?? undefined);
    });
}

/** The worker's fetch for MCP servers. */
export const publicFetch: FetchLike = makePublicFetch();
