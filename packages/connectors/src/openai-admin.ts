import type { CostRow, ListedKey, UsageRow } from "@autopilot/core";
import { HttpError, requestJson, type FetchLike } from "./http";

/**
 * OpenAI's administration endpoints, read with an organization admin key: the costs, the
 * completions' usage, the projects and each project's API keys. GET only, and only to
 * api.openai.com. The shapes are OpenAI's own reference's
 * (developers.openai.com/api/reference/resources/admin, "Usage", "Costs", "Projects", "Project API
 * keys"), read 2026-12-13. Every answer is read field by field: what does not read is left out.
 *
 * The admin key goes in the Authorization header and nowhere else. An error says OpenAI's status
 * (OpenAIAdminError), never what OpenAI answered: its body may echo what was sent.
 */

const BASE = "https://api.openai.com/v1/organization";
const TIMEOUT_MS = 8_000;
const USER_AGENT = "autopilot";
/** Buckets a page asks for: the most the completions endpoint gives by day (costs give up to 180). */
const BUCKETS = 31;
/** Items a list page asks for: the most OpenAI gives. */
const LIST_LIMIT = 100;
/** The most pages one listing follows: far past any real account. */
export const MAX_PAGES = 20;

/** A failed call: OpenAI's status (0: not reached). Its message names the call and the status only. */
export class OpenAIAdminError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(status === 0 ? `OpenAI could not be reached (${what})` : `OpenAI answered ${status} (${what})`);
    this.name = "OpenAIAdminError";
  }
  /** OpenAI refused the key: not an admin key, revoked, or without the right to read this. */
  get refused(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const dayOf = (seconds: unknown): string | null =>
  typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 10) : null;
/** OpenAI gives an amount as a number; a numeric string is taken too. */
function amountOf(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const n = typeof value.value === "string" ? Number(value.value) : value.value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export interface OpenAIAdminOptions {
  fetchImpl?: FetchLike;
  /** Ends every call early: the caller's time is up. */
  signal?: AbortSignal;
}

export class OpenAIAdmin {
  /** Held apart from the object's own fields: it never prints with it. */
  readonly #adminKey: string;
  private readonly options: OpenAIAdminOptions;

  constructor(adminKey: string, options: OpenAIAdminOptions = {}) {
    this.#adminKey = adminKey;
    this.options = options;
  }

  private async get(path: string, query: [string, string][], what: string): Promise<Record<string, unknown>> {
    const url = `${BASE}${path}${query.length === 0 ? "" : `?${new URLSearchParams(query).toString()}`}`;
    try {
      const answer = await requestJson<unknown>(
        "OpenAI",
        url,
        { method: "GET", headers: { authorization: `Bearer ${this.#adminKey}`, "user-agent": USER_AGENT } },
        { fetchImpl: this.options.fetchImpl, timeoutMs: TIMEOUT_MS, signal: this.options.signal },
      );
      if (!isRecord(answer)) throw new OpenAIAdminError(200, `${what}: not a page`);
      return answer;
    } catch (error) {
      if (error instanceof OpenAIAdminError) throw error;
      throw new OpenAIAdminError(error instanceof HttpError ? error.status : 0, what);
    }
  }

  /** Follows `next_page` from the first page, at most `pages` of them. */
  private async buckets(path: string, query: [string, string][], what: string, pages = MAX_PAGES): Promise<Record<string, unknown>[]> {
    const all: Record<string, unknown>[] = [];
    let page: string | null = null;
    for (let n = 0; n < pages; n++) {
      const answer = await this.get(path, page === null ? query : [...query, ["page", page]], what);
      if (Array.isArray(answer.data)) all.push(...answer.data.filter(isRecord));
      page = answer.has_more === true ? str(answer.next_page) : null;
      if (page === null) break;
    }
    return all;
  }

  /**
   * The costs by day from `startSeconds`, grouped by API key and line item (GET
   * /organization/costs). `small`: one bucket of one page, as the key's check and Test read.
   */
  async costs(startSeconds: number, options: { small?: boolean } = {}): Promise<CostRow[]> {
    const query: [string, string][] = [
      ["start_time", String(Math.floor(startSeconds))],
      ["bucket_width", "1d"],
      ["group_by", "api_key_id"],
      ["group_by", "line_item"],
      ["limit", String(options.small ? 1 : BUCKETS)],
    ];
    const buckets = await this.buckets("/costs", query, "costs", options.small ? 1 : MAX_PAGES);
    const rows: CostRow[] = [];
    for (const bucket of buckets) {
      const day = dayOf(bucket.start_time);
      if (day === null || !Array.isArray(bucket.results)) continue;
      for (const result of bucket.results) {
        if (!isRecord(result)) continue;
        const usd = amountOf(result.amount);
        if (usd === null) continue;
        rows.push({ day, keyId: str(result.api_key_id), item: str(result.line_item), model: str(result.model), usd });
      }
    }
    return rows;
  }

  /**
   * The completions' tokens by day from `startSeconds`, of these keys, grouped by key and model
   * (GET /organization/usage/completions).
   */
  async completions(startSeconds: number, keyIds: readonly string[]): Promise<UsageRow[]> {
    const query: [string, string][] = [
      ["start_time", String(Math.floor(startSeconds))],
      ["bucket_width", "1d"],
      ["group_by", "api_key_id"],
      ["group_by", "model"],
      ["limit", String(BUCKETS)],
      ...keyIds.map((id): [string, string] => ["api_key_ids", id]),
    ];
    const rows: UsageRow[] = [];
    for (const bucket of await this.buckets("/usage/completions", query, "completions usage")) {
      const day = dayOf(bucket.start_time);
      if (day === null || !Array.isArray(bucket.results)) continue;
      for (const result of bucket.results) {
        if (!isRecord(result)) continue;
        const input = count(result.input_tokens);
        const cacheRead = count(result.input_cached_tokens);
        const cacheWrite = count(result.input_cache_write_tokens);
        const uncached = typeof result.input_uncached_tokens === "number" ? count(result.input_uncached_tokens) : Math.max(0, input - cacheRead - cacheWrite);
        rows.push({
          day,
          keyId: str(result.api_key_id),
          model: str(result.model),
          tokens: { input: uncached, output: count(result.output_tokens), cacheRead, cacheWrite },
          requests: count(result.num_model_requests),
        });
      }
    }
    return rows;
  }

  /** A list endpoint, page by page with `after`, at most MAX_PAGES. */
  private async list(path: string, what: string): Promise<Record<string, unknown>[]> {
    const all: Record<string, unknown>[] = [];
    let after: string | null = null;
    for (let n = 0; n < MAX_PAGES; n++) {
      const answer = await this.get(path, [["limit", String(LIST_LIMIT)], ...(after === null ? [] : [["after", after] as [string, string]])], what);
      const data = Array.isArray(answer.data) ? answer.data.filter(isRecord) : [];
      all.push(...data);
      after = answer.has_more === true ? (str(answer.last_id) ?? str(data.at(-1)?.id)) : null;
      if (after === null) break;
    }
    return all;
  }

  /** Every API key of every active project, with its redacted value, to match against: never kept. */
  async keys(): Promise<ListedKey[]> {
    const projects = (await this.list("/projects", "projects")).flatMap((one) => {
      const id = str(one.id);
      return id === null || !/^[\w-]{1,100}$/.test(id) ? [] : [{ id, name: str(one.name) }];
    });
    const keys: ListedKey[] = [];
    for (const project of projects) {
      for (const one of await this.list(`/projects/${encodeURIComponent(project.id)}/api_keys`, "project keys")) {
        const id = str(one.id);
        const redacted = str(one.redacted_value);
        if (id === null || redacted === null) continue;
        keys.push({ id, name: str(one.name) ?? id, project: project.name, redacted });
      }
    }
    return keys;
  }
}
