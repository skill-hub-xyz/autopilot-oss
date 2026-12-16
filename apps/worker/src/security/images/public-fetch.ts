import { lookup as dnsLookup } from "node:dns";
import { Agent, request, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

/**
 * The one way the image reader reaches the network: registries, their token services, every
 * redirect, every blob, and the gathering's download of Trivy's database. A Dockerfile names
 * the registry, and a registry names its token service and where its downloads are, so every
 * address here is somebody else's choice. It is held to the public internet:
 *
 * - before any lookup (publicUrl): https, port 443, a DNS name with a dot in it, never an IP
 *   address written out;
 * - at connect time (the lookup handed to the socket): every address the name resolves to is
 *   public, or nothing is connected. The address checked is the one connected to, so a name that
 *   resolves to another address the second time gains nothing.
 *
 * A refusal is NotPublic, said as one plain reason; no answer of a host is ever echoed.
 */

export type RegistryFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; method?: "GET" | "HEAD" }) => Promise<Response>;

/** Refused: the address is not on the public internet, or not one a registry is asked at. */
export class NotPublic extends Error {
  readonly code = "AUTOPILOT_NOT_PUBLIC";
  constructor() {
    super("The address is not a public one.");
  }
}

/** The URL, when it may be asked at all: https, port 443, a DNS name with a dot. Null otherwise. */
export function publicUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443") || url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host) !== 0 || !host.includes(".") || host.endsWith(".")) return null;
  // A name that is all digits and dots is an address however it is spelled (0x7f.1, 2130706433.x).
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host.split(".")[0]!)) return null;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  return url;
}

const V4_BLOCKED: readonly [string, number][] = [
  ["0.0.0.0", 8], // "this network", the unspecified address
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, the cloud's metadata address among them
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

const v4Number = (address: string): number => address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);

function publicV4(address: string): boolean {
  const value = v4Number(address);
  return !V4_BLOCKED.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4Number(base);
    return value >= start && value < start + size;
  });
}

/** An IPv6 address as its eight 16-bit groups. Null when it is not one. */
function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split("%")[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    if (isIP(tail[1]!) !== 4) return null;
    const value = v4Number(tail[1]!);
    text = `${text.slice(0, -tail[1]!.length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((one) => (/^[0-9a-f]{1,4}$/.test(one) ? parseInt(one, 16) : NaN));
  return groups.length === 8 && groups.every((one) => !Number.isNaN(one)) ? groups : null;
}

function publicV6(address: string): boolean {
  const g = v6Groups(address);
  if (g === null) return false;
  const v4 = (): string => `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  if (g.slice(0, 6).every((one) => one === 0)) return g[6] === 0 && g[7]! <= 1 ? false : publicV4(v4()); // ::, ::1, and IPv4-compatible
  if (g.slice(0, 5).every((one) => one === 0) && g[5] === 0xffff) return publicV4(v4()); // IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b) return publicV4(v4()); // NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return false; // unique-local, fd00:ec2::254 among them
  if ((g[0]! & 0xffc0) === 0xfe80) return false; // link-local
  if ((g[0]! & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2002) return publicV4(`${g[1]! >> 8}.${g[1]! & 255}.${g[2]! >> 8}.${g[2]! & 255}`); // 6to4
  return true;
}

/** Whether an address is on the public internet. Anything that cannot be read is not. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return publicV4(address);
  if (family === 6) return publicV6(address);
  return false;
}

export interface Resolved {
  address: string;
  family: number;
}
/** Every address a name resolves to. */
export type LookupAll = (hostname: string) => Promise<Resolved[]>;

const lookupAll: LookupAll = (hostname) =>
  new Promise((resolve, reject) => dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses))));

export interface PublicFetchOptions {
  lookup?: LookupAll;
  /** Tests only: which addresses may be connected to. Public ones, always, in the worker. */
  allowed?: (address: string) => boolean;
  /** Tests only: the port connected to, the URL's being 443 whatever this is. */
  connectPort?: number;
  /** Tests only: the certificate authority of a stand-in server. */
  ca?: string;
}

/** A fetch that asks only public addresses, and never follows a redirect itself. */
export function makePublicFetch(options: PublicFetchOptions = {}): RegistryFetch {
  const resolveAll = options.lookup ?? lookupAll;
  const allowed = options.allowed ?? isPublicAddress;
  // Its own sockets: none is shared with any other caller.
  const agent = new Agent({ keepAlive: true, maxSockets: 8, ...(options.ca ? { ca: options.ca } : {}) });
  return (raw, init) =>
    new Promise<Response>((resolve, reject) => {
      const url = publicUrl(raw);
      if (url === null) {
        reject(new NotPublic());
        return;
      }
      const method = init.method ?? "GET";
      const asked = request(
        {
          host: url.hostname,
          servername: url.hostname,
          port: options.connectPort ?? 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers: { ...init.headers, host: url.hostname, "user-agent": "autopilot-security" },
          signal: init.signal,
          agent,
          lookup: (hostname: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) => {
            resolveAll(hostname).then(
              (addresses) => {
                if (addresses.length === 0 || !addresses.every((one) => allowed(one.address))) {
                  callback(new NotPublic());
                  return;
                }
                if (lookupOptions.all) callback(null, addresses);
                else callback(null, addresses[0]!.address, addresses[0]!.family);
              },
              (error: unknown) => callback(error),
            );
          },
        } as unknown as RequestOptions,
        (answer) => {
          const headers = new Headers();
          for (let at = 0; at + 1 < answer.rawHeaders.length; at += 2) {
            try {
              headers.append(answer.rawHeaders[at]!, answer.rawHeaders[at + 1]!);
            } catch {
              // A header that cannot be held is not read.
            }
          }
          const status = answer.statusCode ?? 502;
          if (status < 200 || status > 599) {
            answer.destroy();
            reject(new Error("The registry gave no answer that can be read."));
            return;
          }
          const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
          if (empty) answer.resume();
          resolve(new Response(empty ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), { status, headers }));
        },
      );
      asked.on("error", (error) => reject(error));
      asked.end();
    });
}

export const publicFetch: RegistryFetch = makePublicFetch();

/**
 * A body read to its end, or until `maxBytes`: past that it is cancelled and null is answered,
 * so a registry that sends without end costs `maxBytes` of memory and no more.
 */
export async function readBounded(answer: Response, maxBytes: number): Promise<Buffer | null> {
  if (!answer.body) return Buffer.alloc(0);
  const declared = Number(answer.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await answer.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = answer.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
