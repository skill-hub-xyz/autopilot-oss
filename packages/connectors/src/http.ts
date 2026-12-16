export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A non-2xx answer from an outside service. The message never contains what we sent. */
export class HttpError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    readonly bodySnippet: string,
  ) {
    super(`${service} answered ${status}: ${bodySnippet}`);
    this.name = "HttpError";
  }
}

export interface RequestOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Ends the request early too, when it is aborted: a stop, say. The time limit stands. */
  signal?: AbortSignal;
}

async function request(
  service: string,
  url: string,
  init: RequestInit,
  options: RequestOptions,
): Promise<{ status: number; text: string }> {
  const doFetch = options.fetchImpl ?? (fetch as FetchLike);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const response = await doFetch(url, {
    ...init,
    signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(service, response.status, text.replace(/\s+/g, " ").slice(0, 300));
  }
  return { status: response.status, text };
}

/** The answer as text, whatever it is. A non-2xx answer fails as it does for JSON. */
export async function requestText(
  service: string,
  url: string,
  init: RequestInit,
  options: RequestOptions = {},
): Promise<string> {
  return (await request(service, url, init, options)).text;
}

export async function requestJson<T>(
  service: string,
  url: string,
  init: RequestInit,
  options: RequestOptions = {},
): Promise<T> {
  const { status, text } = await request(service, url, init, options);
  if (text === "") return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(service, status, "response was not JSON");
  }
}
