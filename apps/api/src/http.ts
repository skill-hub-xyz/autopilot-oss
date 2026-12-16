import { isRecord } from "@autopilot/core";

/** A request that arrived through the Lambda function URL. */
export interface HttpRequest {
  method: string;
  path: string;
  /** Header names in lower case. */
  headers: Record<string, string>;
  /** The body exactly as sent. Signatures are checked against these bytes. */
  rawBody: Buffer;
  /** The function URL's own host name, as Lambda reports it. */
  host: string;
  /** What follows "?" in the address, as sent. Empty when there is none. */
  query: string;
  /** The cookies the browser sent, by name. */
  cookies: Record<string, string>;
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  /** Each entry is one Set-Cookie line. Lambda's function URL takes them in this field. */
  cookies?: string[];
}

/** Null when the event is not an HTTP request (a direct invocation). */
export function parseHttpEvent(event: unknown): HttpRequest | null {
  if (!isRecord(event)) return null;
  const context = event.requestContext;
  if (!isRecord(context) || !isRecord(context.http)) return null;

  const headers: Record<string, string> = {};
  if (isRecord(event.headers)) {
    for (const [name, value] of Object.entries(event.headers)) {
      if (typeof value === "string") headers[name.toLowerCase()] = value;
    }
  }
  const body = typeof event.body === "string" ? event.body : "";
  const http = context.http;
  return {
    method: typeof http.method === "string" ? http.method.toUpperCase() : "",
    path:
      typeof event.rawPath === "string"
        ? event.rawPath
        : typeof http.path === "string"
          ? http.path
          : "/",
    headers,
    rawBody: event.isBase64Encoded === true ? Buffer.from(body, "base64") : Buffer.from(body, "utf8"),
    host: typeof context.domainName === "string" ? context.domainName : "",
    query: typeof event.rawQueryString === "string" ? event.rawQueryString : "",
    cookies: parseCookies(event.cookies, headers.cookie),
  };
}

/**
 * Lambda hands the cookies over as a list of "name=value". The Cookie header is read as
 * well, in case a request arrives with only that. The first value of a name is kept.
 */
function parseCookies(list: unknown, header: string | undefined): Record<string, string> {
  const pairs = [
    ...(Array.isArray(list) ? list.filter((pair): pair is string => typeof pair === "string") : []),
    ...(header ? header.split(";") : []),
  ];
  const cookies: Record<string, string> = Object.create(null);
  for (const pair of pairs) {
    const cut = pair.indexOf("=");
    if (cut <= 0) continue;
    const name = pair.slice(0, cut).trim();
    if (name && !(name in cookies)) cookies[name] = pair.slice(cut + 1).trim();
  }
  return cookies;
}

export function json(statusCode: number, body: unknown): HttpResponse {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(body),
  };
}

export function bearerToken(request: HttpRequest): string | undefined {
  const header = request.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

const FUNCTION_URL_HOST = /^[a-z0-9]+\.lambda-url\.[a-z0-9-]+\.on\.aws$/;

/** True for the address of a Lambda function URL: https, that host shape, no path. */
export function isFunctionUrl(url: string): boolean {
  return url.startsWith("https://") && FUNCTION_URL_HOST.test(url.slice("https://".length));
}

/**
 * The address workers call back. It is taken from the request Lambda delivered, and only
 * accepted when it has the shape of a function URL, so a run token is never sent anywhere
 * else.
 */
export function publicBaseUrl(request: HttpRequest, override?: string): string | null {
  if (override) return override.replace(/\/+$/, "");
  return FUNCTION_URL_HOST.test(request.host) ? `https://${request.host}` : null;
}
