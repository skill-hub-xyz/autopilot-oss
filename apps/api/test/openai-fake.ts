/**
 * A made-up OpenAI administration API, in the shapes OpenAI's own reference gives
 * (developers.openai.com/api/reference/resources/admin: "Costs", "Usage" › "Completions",
 * "Projects", "Project API keys"; read 2026-12-13). It answers only GETs with an admin key it
 * was told of, pages as OpenAI does (`next_page` for buckets, `after` for lists), and records
 * every request. Nothing here is a real key, account or figure.
 */

export interface FakeKey {
  id: string;
  name: string;
  /** The key's value: only its redacted form is ever answered. */
  value: string;
}

export interface FakeProject {
  id: string;
  name: string;
  keys: FakeKey[];
}

/** A day's charge, as one cost result. */
export interface FakeCost {
  day: string;
  keyId: string | null;
  item: string | null;
  model: string | null;
  usd: number;
}

/** A day's tokens for a key and model, as one completions result. */
export interface FakeUsage {
  day: string;
  keyId: string;
  model: string;
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  requests: number;
}

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const secondsOf = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;
const dayOf = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** OpenAI's redacted form: the first three characters and the last four, as "sk-...wxyz". */
export const redact = (value: string) => `${value.slice(0, 3)}...${value.slice(-4)}`;

/** `takes`: whether a key is an admin key of this made-up organization. */
export function fakeOpenAI(takes: (key: string) => boolean) {
  const state = {
    projects: [] as FakeProject[],
    costs: [] as FakeCost[],
    usage: [] as FakeUsage[],
    /** Answer every call with this status instead (401: a key that is not an admin key). Null: answer. */
    status: null as number | null,
    /** Throw as the network does when it is down. */
    down: false,
    /** Buckets a page of costs or usage holds, whatever the limit asked: to make pages. */
    pageBuckets: 31,
    /** Items a page of a list holds. */
    pageItems: 100,
  };
  const requests: { url: string; method: string; authorization: string }[] = [];

  /** Day buckets from `start` up to the newest day there is, each with its results. */
  function buckets<T extends { day: string }>(rows: readonly T[], start: number, result: (rows: T[]) => unknown[], query: URLSearchParams) {
    const days = [...new Set(rows.map((one) => one.day))].filter((day) => secondsOf(day) >= start).sort();
    const from = query.get("page") ? Number(query.get("page")!.replace("page_", "")) : 0;
    const limit = Math.min(Number(query.get("limit") ?? "7"), state.pageBuckets);
    const shown = days.slice(from, from + limit);
    const more = from + limit < days.length;
    return {
      object: "page",
      data: shown.map((day) => ({ object: "bucket", start_time: secondsOf(day), end_time: secondsOf(day) + 86_400, results: result(rows.filter((one) => one.day === day)) })),
      has_more: more,
      next_page: more ? `page_${from + limit}` : null,
    };
  }

  function listed<T extends { id: string }>(items: readonly T[], query: URLSearchParams, shape: (one: T) => unknown) {
    const after = query.get("after");
    const from = after === null ? 0 : items.findIndex((one) => one.id === after) + 1;
    const limit = Math.min(Number(query.get("limit") ?? "20"), state.pageItems);
    const shown = items.slice(from, from + limit);
    return { object: "list", data: shown.map(shape), first_id: shown[0]?.id ?? null, last_id: shown.at(-1)?.id ?? null, has_more: from + limit < items.length };
  }

  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const authorization = String(((init?.headers ?? {}) as Record<string, string>).authorization ?? "");
    requests.push({ url, method, authorization });
    if (!url.startsWith("https://api.openai.com/v1/organization/")) throw new Error(`unexpected request to ${url}`);
    if (state.down) throw new TypeError("fetch failed");
    if (method !== "GET") return answer(405, { error: { message: "only GET here" } });
    if (!authorization.startsWith("Bearer ") || !takes(authorization.slice(7))) return answer(401, { error: { message: "Incorrect API key provided: an admin key is required" } });
    if (state.status !== null) return answer(state.status, { error: { message: `made-up error ${state.status}, quoting ${authorization}` } });
    const address = new URL(url);
    const query = address.searchParams;
    const path = address.pathname.replace("/v1/organization", "");
    if (path === "/costs") {
      const groups = query.getAll("group_by");
      return answer(
        200,
        buckets(state.costs, Number(query.get("start_time")), (rows) =>
          rows.map((one) => ({
            object: "organization.costs.result",
            amount: { value: one.usd, currency: "usd" },
            line_item: groups.includes("line_item") ? one.item : null,
            model: groups.includes("line_item") ? one.model : null,
            project_id: null,
            api_key_id: groups.includes("api_key_id") ? one.keyId : null,
            quantity: null,
            quantity_unit: null,
          })),
          query,
        ),
      );
    }
    if (path === "/usage/completions") {
      const keys = query.getAll("api_key_ids");
      const rows = state.usage.filter((one) => keys.length === 0 || keys.includes(one.keyId));
      return answer(
        200,
        buckets(rows, Number(query.get("start_time")), (day) =>
          day.map((one) => ({
            object: "organization.usage.completions.result",
            input_tokens: one.input + one.cached + one.cacheWrite,
            input_cached_tokens: one.cached,
            input_cache_write_tokens: one.cacheWrite,
            input_uncached_tokens: one.input,
            output_tokens: one.output,
            num_model_requests: one.requests,
            api_key_id: one.keyId,
            model: one.model,
            project_id: null,
            user_id: null,
            batch: null,
            service_tier: null,
          })),
          query,
        ),
      );
    }
    if (path === "/projects") {
      return answer(200, listed(state.projects, query, (one) => ({ id: one.id, object: "organization.project", name: one.name, created_at: 1711471533, archived_at: null, status: "active" })));
    }
    const keys = /^\/projects\/([^/]+)\/api_keys$/.exec(path);
    if (keys) {
      const project = state.projects.find((one) => one.id === decodeURIComponent(keys[1]!));
      if (!project) return answer(404, { error: { message: "No such project" } });
      return answer(
        200,
        listed(project.keys, query, (one) => ({
          object: "organization.project.api_key",
          redacted_value: redact(one.value),
          name: one.name,
          created_at: 1711471533,
          status: "active",
          deleted_at: null,
          expires_at: null,
          last_used_at: 1711471534,
          id: one.id,
          owner_project_access: "active",
          owner: { type: "service_account", service_account: { id: "svc_made_up", name: "made-up", created_at: 1711471533, role: "member" } },
        })),
      );
    }
    return answer(404, { error: { message: "Not found" } });
  };

  return { state, requests, fetchImpl, dayOf };
}
