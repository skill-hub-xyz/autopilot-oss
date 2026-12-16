import { HttpError, requestJson, requestText, type FetchLike } from "./http";

/**
 * What Runners, Releases and Environments read from GitHub, one repository at a time, with a
 * token the caller brings: workflow runs, their jobs, the end of a job's log, how long a run
 * took, re-running one job, and the pull requests that were merged, with their own summaries.
 *
 * A token's kind decides what it may do (see RepoAccess in ./github): "actions" reads runs,
 * jobs, logs and timing; "rerun" may re-run a job and nothing else; "pulls" reads pull
 * requests; "read" reads files and commits.
 */

const API = "https://api.github.com";

const BASE_HEADERS = {
  accept: "application/vnd.github+json",
  "user-agent": "autopilot-control",
};

/** GitHub's largest page. */
const PAGE = 100;
/** Pages of one attempt's jobs read at most. A matrix makes up to 256 jobs. */
const JOB_PAGES = 5;
/** GitHub's statuses of a run that has not finished: queued, running, or waiting to. */
const UNFINISHED = ["queued", "in_progress", "waiting", "requested", "pending"] as const;

/** A job's log is read up to this many bytes from its end. The failure is near the end. */
export const LOG_TAIL_BYTES = 256_000;

/** One workflow run, as GitHub lists it. Only what is read here. */
export interface WorkflowRun {
  id: number;
  workflowId: number;
  /** The workflow's name, such as "Test". */
  name: string;
  /** Its file, such as ".github/workflows/test.yml". */
  path: string;
  /** What started it: push, pull_request, workflow_dispatch, schedule. */
  event: string;
  branch: string | null;
  sha: string;
  /** queued, in_progress, completed, waiting, requested or pending. */
  status: string;
  /** success, failure, cancelled, skipped, timed_out, … Null until it completes. */
  conclusion: string | null;
  runNumber: number;
  /** How many times it was run: 2 after one re-run. */
  runAttempt: number;
  /** ISO 8601 */
  createdAt: string;
  /** When its latest attempt began. ISO 8601 */
  startedAt: string;
  /**
   * When GitHub last changed it. ISO 8601. For a finished run that is mostly when it ended,
   * but GitHub touches old runs again now and then: see GitHubActions.durationSeconds.
   */
  updatedAt: string;
  url: string;
  /** The title GitHub shows, such as the commit's first line or the pull request's title. */
  title: string;
  /** When the commit it ran on was made. ISO 8601. Null when GitHub did not say. */
  commitAt: string | null;
  /**
   * The pull requests GitHub ties to the run, by number: those of the same repository. Empty
   * in the 30 days' list (`runs`), which asks GitHub to leave them out.
   */
  pulls: number[];
}

export interface WorkflowStep {
  name: string;
  number: number;
  /** queued, in_progress, completed, … as for a job. */
  status: string;
  conclusion: string | null;
  /** ISO 8601, to the second: GitHub drops the fraction. Null until it starts. */
  startedAt: string | null;
  completedAt: string | null;
}

export interface WorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  /** ISO 8601. Null until it starts. */
  startedAt: string | null;
  completedAt: string | null;
  /** The job on GitHub. */
  url: string | null;
  steps: WorkflowStep[];
}

export interface Workflow {
  id: number;
  name: string;
  path: string;
  state: string;
}

/** The jobs of one attempt of a run. */
export interface JobList {
  jobs: WorkflowJob[];
  /** The attempt has more jobs than were read. */
  more: boolean;
}

/** A merged pull request, with what Releases shows of it. */
export interface ShippedPull {
  number: number;
  title: string;
  url: string;
  /** ISO 8601 */
  mergedAt: string;
  /** The commit its merge made on the base branch. */
  mergeSha: string | null;
  author: string | null;
  branch: string;
  /** Its description, cut to BODY_CHARS. Empty when it has none. */
  body: string;
}

/** The start of a description that is kept: the summary is at the top. */
export const BODY_CHARS = 20_000;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function readRun(raw: unknown): WorkflowRun | null {
  if (typeof raw !== "object" || raw === null) return null;
  const run = raw as Record<string, unknown>;
  const id = num(run.id);
  const createdAt = str(run.created_at);
  const url = str(run.html_url);
  if (id === null || createdAt === null || url === null) return null;
  const head = (run.head_commit ?? null) as Record<string, unknown> | null;
  return {
    id,
    workflowId: num(run.workflow_id) ?? 0,
    name: str(run.name) ?? "",
    path: str(run.path) ?? "",
    event: str(run.event) ?? "",
    branch: str(run.head_branch),
    sha: str(run.head_sha) ?? "",
    status: str(run.status) ?? "",
    conclusion: str(run.conclusion),
    runNumber: num(run.run_number) ?? 0,
    runAttempt: num(run.run_attempt) ?? 1,
    createdAt,
    startedAt: str(run.run_started_at) ?? createdAt,
    updatedAt: str(run.updated_at) ?? createdAt,
    url,
    title: str(run.display_title) ?? "",
    commitAt: head && typeof head === "object" ? str(head.timestamp) : null,
    pulls: (Array.isArray(run.pull_requests) ? run.pull_requests : []).flatMap((pull: unknown) => {
      const number = typeof pull === "object" && pull !== null ? num((pull as Record<string, unknown>).number) : null;
      return number !== null && Number.isInteger(number) && number > 0 ? [number] : [];
    }),
  };
}

function readJob(raw: unknown): WorkflowJob | null {
  if (typeof raw !== "object" || raw === null) return null;
  const job = raw as Record<string, unknown>;
  const id = num(job.id);
  if (id === null) return null;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return {
    id,
    name: str(job.name) ?? "",
    status: str(job.status) ?? "",
    conclusion: str(job.conclusion),
    startedAt: str(job.started_at),
    completedAt: str(job.completed_at),
    url: str(job.html_url),
    steps: steps.flatMap((step: unknown) => {
      if (typeof step !== "object" || step === null) return [];
      const s = step as Record<string, unknown>;
      return [
        {
          name: str(s.name) ?? "",
          number: num(s.number) ?? 0,
          status: str(s.status) ?? "",
          conclusion: str(s.conclusion),
          startedAt: str(s.started_at),
          completedAt: str(s.completed_at),
        },
      ];
    }),
  };
}

/** The day a time falls on, as GitHub's `created` filter takes it. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One repository's GitHub Actions, reached with a token of the kind each call needs. */
export class GitHubActions {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get base(): string {
    return `${API}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.name)}`;
  }

  private headers(): Record<string, string> {
    return { ...BASE_HEADERS, authorization: `Bearer ${this.token}` };
  }

  private get<T>(path: string, timeoutMs?: number): Promise<T> {
    return requestJson<T>(
      "GitHub",
      `${this.base}${path}`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl, timeoutMs },
    );
  }

  /**
   * The runs created since a time, newest first, 100 to a page up to `maxPages` pages.
   * `more`: GitHub has more than were read.
   */
  async runs(since: number, maxPages = 5): Promise<{ runs: WorkflowRun[]; more: boolean }> {
    const runs: WorkflowRun[] = [];
    let total = 0;
    for (let page = 1; page <= maxPages; page++) {
      const query = new URLSearchParams({
        created: `>=${dayOf(since)}`,
        per_page: String(PAGE),
        page: String(page),
        exclude_pull_requests: "true",
      });
      const answer = await this.get<{ total_count?: unknown; workflow_runs?: unknown }>(
        `/actions/runs?${query.toString()}`,
      );
      total = num(answer?.total_count) ?? total;
      const list = Array.isArray(answer?.workflow_runs) ? answer.workflow_runs : [];
      for (const raw of list) {
        const run = readRun(raw);
        if (run && Date.parse(run.createdAt) >= since) runs.push(run);
      }
      if (list.length < PAGE) return { runs, more: false };
    }
    return { runs, more: total > runs.length };
  }

  /** The workflows of the repository. */
  async workflows(): Promise<Workflow[]> {
    const answer = await this.get<{ workflows?: unknown }>(`/actions/workflows?per_page=${PAGE}`);
    const list = Array.isArray(answer?.workflows) ? answer.workflows : [];
    return list.flatMap((raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return [];
      const w = raw as Record<string, unknown>;
      const id = num(w.id);
      if (id === null) return [];
      return [{ id, name: str(w.name) ?? "", path: str(w.path) ?? "", state: str(w.state) ?? "" }];
    });
  }

  /** One workflow's newest runs, of any age, newest first. With `branch`, only that branch's. */
  async workflowRuns(workflowId: number, count = 20, branch?: string): Promise<WorkflowRun[]> {
    const only = branch === undefined ? "" : `&branch=${encodeURIComponent(branch)}`;
    const answer = await this.get<{ workflow_runs?: unknown }>(
      `/actions/workflows/${workflowId}/runs?per_page=${Math.min(count, PAGE)}${only}`,
    );
    const list = Array.isArray(answer?.workflow_runs) ? answer.workflow_runs : [];
    return list.map(readRun).filter((run): run is WorkflowRun => run !== null);
  }

  /** One run, or null when the repository has none with that id. */
  async run(id: number): Promise<WorkflowRun | null> {
    try {
      return readRun(await this.get<unknown>(`/actions/runs/${id}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * The jobs of one attempt of a run, in GitHub's order, 100 to a page up to JOB_PAGES pages.
   * `more`: the attempt has more jobs than were read.
   */
  async jobs(runId: number, attempt: number): Promise<JobList> {
    const jobs: WorkflowJob[] = [];
    let total: number | null = null;
    let listed = 0;
    for (let page = 1; page <= JOB_PAGES; page++) {
      const answer = await this.get<{ total_count?: unknown; jobs?: unknown }>(
        `/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${PAGE}&page=${page}`,
      );
      total = num(answer?.total_count) ?? total;
      const list = Array.isArray(answer?.jobs) ? answer.jobs : [];
      listed += list.length;
      for (const raw of list) {
        const job = readJob(raw);
        if (job) jobs.push(job);
      }
      if (list.length < PAGE || (total !== null && listed >= total)) return { jobs, more: false };
    }
    return { jobs, more: total === null || total > listed };
  }

  /**
   * One workflow's runs that have not finished, of any age, as a run someone started again is:
   * queued, running, or waiting to.
   */
  async unfinishedRuns(workflowId: number): Promise<WorkflowRun[]> {
    const answers = await Promise.all(
      UNFINISHED.map((status) =>
        this.get<{ workflow_runs?: unknown }>(`/actions/workflows/${workflowId}/runs?per_page=10&status=${status}`),
      ),
    );
    const byId = new Map<number, WorkflowRun>();
    for (const answer of answers) {
      for (const raw of Array.isArray(answer?.workflow_runs) ? answer.workflow_runs : []) {
        const run = readRun(raw);
        if (run) byId.set(run.id, run);
      }
    }
    return [...byId.values()];
  }

  /** How long a run took, in seconds. Null when GitHub does not say. */
  async durationSeconds(runId: number): Promise<number | null> {
    const answer = await this.get<{ run_duration_ms?: unknown }>(`/actions/runs/${runId}/timing`);
    const ms = num(answer?.run_duration_ms);
    return ms === null ? null : Math.round(ms / 1000);
  }

  /**
   * The end of a job's log, up to LOG_TAIL_BYTES, as GitHub wrote it. Null when the log is
   * gone: GitHub keeps logs for a while only.
   */
  async jobLog(jobId: number): Promise<string | null> {
    const answer = await this.openLog(jobId, 15_000);
    return answer === null ? null : await readTail(answer, LOG_TAIL_BYTES);
  }

  /**
   * A job's whole log, as GitHub wrote it, in pieces of text as they arrive: for a reader that
   * goes through all of it and keeps only what it needs. Null when the log is gone. The read
   * stops with an error once `timeoutMs` have passed since the log was asked for.
   */
  async jobLogPieces(jobId: number, timeoutMs = 25_000): Promise<AsyncIterable<string> | null> {
    const answer = await this.openLog(jobId, timeoutMs);
    return answer === null ? null : textPieces(answer);
  }

  /**
   * The answer that holds a job's log, its body not read yet. Null when the log is gone.
   *
   * GitHub answers with a redirect to a short-lived address of its storage. That address is
   * followed by hand and without the token: it needs none, and the token goes to GitHub alone.
   */
  private async openLog(jobId: number, storageTimeoutMs: number): Promise<Response | null> {
    const doFetch = this.fetchImpl ?? (fetch as FetchLike);
    const first = await doFetch(`${this.base}/actions/jobs/${jobId}/logs`, {
      method: "GET",
      headers: this.headers(),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (first.status === 404 || first.status === 410) return null;
    let answer = first;
    if (first.status >= 300 && first.status < 400) {
      const where = first.headers.get("location");
      if (!where || !where.startsWith("https://")) {
        throw new HttpError("GitHub", first.status, "the log's address was not given");
      }
      answer = await doFetch(where, {
        method: "GET",
        headers: { "user-agent": BASE_HEADERS["user-agent"] },
        signal: AbortSignal.timeout(storageTimeoutMs),
      });
    }
    if (answer.status === 404 || answer.status === 410) return null;
    if (!answer.ok) throw new HttpError("GitHub", answer.status, "the log could not be read");
    return answer;
  }

  /** Re-runs one job of a run. The token must be a "rerun" token. */
  async rerunJob(jobId: number): Promise<void> {
    await requestText(
      "GitHub",
      `${this.base}/actions/jobs/${jobId}/rerun`,
      { method: "POST", headers: { ...this.headers(), "content-type": "application/json" }, body: "{}" },
      { fetchImpl: this.fetchImpl },
    );
  }
}

/** A body as text, piece by piece as it arrives. A character split between two pieces is kept whole. */
async function* textPieces(response: Response): AsyncIterable<string> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) yield decoder.decode(value, { stream: true });
    }
    const rest = decoder.decode();
    if (rest !== "") yield rest;
  } finally {
    // A reader that stops early lets the rest of the body go.
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * The last `maxBytes` of a body, read as it arrives, so that a log of many megabytes is not
 * held whole. A cut that falls inside a line drops the rest of that line.
 */
export async function readTail(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let kept: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.length === 0) continue;
    kept.push(value);
    size += value.length;
    while (size > maxBytes && kept.length > 1 && size - kept[0]!.length >= maxBytes) {
      size -= kept[0]!.length;
      kept = kept.slice(1);
      cut = true;
    }
  }
  let bytes = new Uint8Array(size);
  let at = 0;
  for (const piece of kept) {
    bytes.set(piece, at);
    at += piece.length;
  }
  if (bytes.length > maxBytes) {
    bytes = bytes.slice(bytes.length - maxBytes);
    cut = true;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (!cut) return text;
  const firstBreak = text.indexOf("\n");
  return firstBreak === -1 ? "" : text.slice(firstBreak + 1);
}

/** One repository's merged pull requests and its branches' newest commits. */
export class GitHubShipped {
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly name: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private get base(): string {
    return `${API}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.name)}`;
  }

  private headers(accept = BASE_HEADERS.accept): Record<string, string> {
    return { ...BASE_HEADERS, accept, authorization: `Bearer ${this.token}` };
  }

  /**
   * The pull requests merged since a time, newest first, with their descriptions. Closed ones
   * are read by when they last changed, until a page reaches back past `since`. Needs a
   * "pulls" token. `more`: the pages ran out first.
   */
  async mergedPulls(since: number, maxPages = 3): Promise<{ pulls: ShippedPull[]; more: boolean }> {
    const pulls = new Map<number, ShippedPull>();
    for (let page = 1; page <= maxPages; page++) {
      const query = new URLSearchParams({
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: String(PAGE),
        page: String(page),
      });
      const answer = await requestJson<unknown>(
        "GitHub",
        `${this.base}/pulls?${query.toString()}`,
        { method: "GET", headers: this.headers() },
        { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
      );
      const list = Array.isArray(answer) ? answer : [];
      for (const raw of list) {
        if (typeof raw !== "object" || raw === null) continue;
        const pull = raw as Record<string, unknown>;
        const number = num(pull.number);
        const url = str(pull.html_url);
        const mergedAt = str(pull.merged_at);
        if (number === null || url === null || mergedAt === null) continue;
        if (!(Date.parse(mergedAt) >= since)) continue;
        const user = (pull.user ?? null) as Record<string, unknown> | null;
        const head = (pull.head ?? null) as Record<string, unknown> | null;
        pulls.set(number, {
          number,
          title: str(pull.title) ?? "",
          url,
          mergedAt,
          mergeSha: str(pull.merge_commit_sha),
          author: user ? str(user.login) : null,
          branch: head ? (str(head.ref) ?? "") : "",
          body: (str(pull.body) ?? "").slice(0, BODY_CHARS),
        });
      }
      const last = list[list.length - 1] as Record<string, unknown> | undefined;
      const changed = last ? Date.parse(str(last.updated_at) ?? "") : NaN;
      if (list.length < PAGE || !(changed >= since)) {
        return { pulls: sortNewest([...pulls.values()]), more: false };
      }
    }
    return { pulls: sortNewest([...pulls.values()]), more: true };
  }

  /** The newest commit of a branch, in full. Null when there is no such branch. Needs a "read" token. */
  async headSha(branch: string): Promise<string | null> {
    try {
      const sha = await requestText(
        "GitHub",
        `${this.base}/commits/${branch.split("/").map(encodeURIComponent).join("/")}`,
        { method: "GET", headers: this.headers("application/vnd.github.sha") },
        { fetchImpl: this.fetchImpl },
      );
      const trimmed = sha.trim();
      return /^[0-9a-f]{40,64}$/.test(trimmed) ? trimmed : null;
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 422)) return null;
      throw error;
    }
  }
}

const sortNewest = (pulls: ShippedPull[]) =>
  pulls.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
