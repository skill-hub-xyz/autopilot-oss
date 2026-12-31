import {
  CLAUDE_TOKEN_ROUTE,
  COMMIT_SHA,
  MAX_PLAN_PARTS,
  REQUESTED_WIDE,
  RUN_ID,
  isAutopilotBranch,
  isRecord,
  readAnswerRecord,
  readAsk,
  readHistory,
  readBaseUnits,
  readKeptSession,
  readLinked,
  readOthers,
  readRunSkills,
  readTicketFilesAnswer,
  type AnswerReads,
  type AskPlan,
  type AskQuestion,
  type BaseUnitVerdict,
  type GitHubAccess,
  type KeptPullReview,
  type KeptSession,
  type OtherPart,
  type PartOfPlan,
  type PlanInput,
  type PlanRepo,
  type RepositoryAsk,
  type RepositoryGrant,
  type RequestedTakes,
  type ResumePoint,
  type TicketHistory,
  type TicketLookup,
  type SharedResume,
  type RunExplained,
  type RunInput,
  type RunResult,
  type RunSkills,
  type RunTool,
  type WorkerInput,
  type LimitReading,
  type SignInSeen,
  type ClaudePlan,
  REPO_KEY,
  checkRepositories,
  setRepositories,
  repoByKey,
} from "@autopilot/core";
import type { SignedUpload } from "@autopilot/core/security";
import { HttpError, requestJson, type FetchLike } from "@autopilot/connectors/http";
import type { FilesPort } from "./ticket-files";

/** The worker's only line to the outside besides GitHub: the control function. */
export interface ControlPort {
  /** A coding run's input, or a planning run's. The run's token decides which. */
  input(): Promise<WorkerInput>;
  token(): Promise<GitHubAccess>;
  result(result: RunResult): Promise<void>;
  /** Keeps the pull request's code review for its ticket's page (ReviewPort). Left out: nothing is kept. */
  reviewed?: ReviewPort["reviewed"];
  /**
   * The kept copy of an imported skill the run's input names, by its key, as the control function
   * hands it (unchecked: the worker checks it). Null when it gives none. Left out: none is asked for.
   */
  skillCopy?(copy: string): Promise<unknown>;
  /**
   * Has the control function open the run's pull request from its branch (POST /runs/pull): in
   * the name of the run's person where it can, else in the App's. Null when this control function
   * opens none (one from before it did, during an update): the worker opens it itself, with the
   * App's token, as it did before. Throws as any call does. Left out: the worker opens it itself.
   */
  openPull?(pull: { title: string; head: string; base: string; body: string }): Promise<OpenedPull | null>;
  /**
   * A reading of the plan as it comes, with how the agents signed in so far (POST /runs/limit):
   * tried once, quickly, its failure dropped; the result hands every reading in again. Left out:
   * none is sent.
   */
  limit?(reading: LimitReading, seen: SignInSeen): Promise<void>;
}

/** The run's pull request as the control function opened it, and in whose name. */
export interface OpenedPull {
  url: string;
  number: number;
  as: "person" | "app";
}

/**
 * The same line for a task that belongs to no ticket: a draft, a review, an explanation of a
 * fix, a fix of a pull request's conflicts, a tool test. Each kind's mode reads its own input
 * and sends its own result, and checks both itself.
 */
export interface TaskControlPort {
  input(): Promise<unknown>;
  result(result: unknown): Promise<void>;
  /**
   * A token that pushes to the task's one repository. Only a fix of conflicts asks for one, once
   * it has a commit to push, and the control function gives it only while that fix is still the
   * one asked for. The other tasks push nothing, and are refused.
   */
  token?(): Promise<GitHubAccess>;
}

/**
 * A coding run's session with the person (docs/sessions.md): the ask it waits on, its answer,
 * and what the person writes to Claude meanwhile. The control function keeps them.
 */
export interface SessionPort {
  /** Keeps the ask as the run's pending ask. One at a time. */
  openAsk(ask: OpenAsk): Promise<void>;
  /**
   * Withdraws an ask the session stopped waiting for. True: it is withdrawn, so nobody's answer
   * can be taken for it any more. False: the person's answer was taken first (or the ask is not
   * the one pending): read it with `answer`. The two cannot both happen. TakenFirst: the answer
   * was taken first, and the call says which, as it does again when made again (a newer control
   * function; an older one says false).
   */
  closeAsk(askId: string): Promise<boolean | TakenFirst>;
  /**
   * Leaves an ask nobody answered in time for later, as the run stops: it stays open on the run's
   * page, and its answer starts the ticket's next run. True: it is left, so this run can take no
   * answer for it any more. False: the person's answer was taken first: read it with `answer`.
   * TakenFirst: as with closeAsk.
   */
  parkAsk(askId: string): Promise<boolean | TakenFirst>;
  /** The answer to an ask, as kept (unchecked), or null while there is none. One try. */
  answer(askId: string): Promise<unknown>;
  /** What the person wrote after message `after`, as kept (unchecked). One try. */
  messages(after: number): Promise<unknown[]>;
}

/** The person's answer, taken before the worker's close of the ask: as kept (unchecked). */
export interface TakenFirst {
  answer: unknown;
}

/**
 * An ask as the worker sends it: the control function adds the run, the ticket and the time.
 * `reads` is what this worker reads an answer by (core's OWN_READS): an answer is held to it.
 */
export type OpenAsk = (
  | { askId: string; kind: "questions"; questions: AskQuestion[] }
  | { askId: string; kind: "plan"; plan: AskPlan }
) & { waitUntil: string; reads?: AnswerReads };

/**
 * Where a run may upload its transcript: an address signed for one object, for a few minutes.
 * Null when the control function gives none (no bucket yet, or not built).
 */
export interface UploadPort {
  uploadUrl(): Promise<{ url: string; contentType: string } | null>;
}

/**
 * Where a coding run may upload its screenshots (steps/screenshots.ts): for each, an address
 * signed for one object, by its number, for exactly that many bytes of PNG, for a few minutes.
 * In the order asked. Null when the control function gives none.
 */
export interface ScreenshotPort {
  screenshotUrls(shots: readonly { n: number; bytes: number }[]): Promise<string[] | null>;
}

/**
 * Where a coding run that stops with Claude's questions keeps its session (steps/resume.ts): it
 * says what it keeps, and gets an address to upload each file to, for exactly its size, for a
 * few minutes. `patch` is null when it keeps none. Null when the control function keeps nothing.
 */
export interface ResumePort {
  keepSession(kept: KeptSession): Promise<{ session: string; patch: string | null } | null>;
}

/**
 * Where a coding run, as it ends, uploads one packed run folder of its ticket's from the shared
 * disk (steps/shared.ts, tidyShared): an address signed for exactly that many bytes, for a few
 * minutes. Null when the control function gives none.
 */
export interface ArchivePort {
  archiveUrl(runId: string, bytes: number): Promise<string | null>;
}

/**
 * Where a coding run keeps its pull request's code review, once its rounds are settled
 * (steps/code-review.ts, POST /runs/review): the ticket's page reads it into its Code review card.
 * Throws when the control function does not take it.
 */
export interface ReviewPort {
  reviewed(kept: KeptPullReview): Promise<void>;
}

/**
 * Where a coding run hands in its own explanation of its pull request, once that has a number,
 * or says why it wrote none (steps/explain.ts). Throws when the control function does not take it.
 */
export interface ExplanationPort {
  explained(told: RunExplained): Promise<void>;
}

/**
 * What a repository's tests did on one base commit, kept by the control function for the next
 * run on that commit (core's base-failures.ts; steps/tests.ts). `readBase` gives null when
 * nothing is kept, or it cannot be read: the run then checks the base itself. `keepBase` never
 * throws: a record that is not kept costs the next run one run on the base.
 */
export interface BaseFailuresPort {
  readBase(commit: string): Promise<BaseUnitVerdict[] | null>;
  keepBase(commit: string, units: readonly BaseUnitVerdict[]): Promise<void>;
}

/** A ticket's pictures and files, with addresses signed for the runner to download (ticket-files.ts). */
export type { FilesPort };

/**
 * What a coding run may find out beyond its own repository (context.ts): another ticket's card,
 * and a token that reads one other repository. A refusal comes as `{ refused }`, in words for
 * Claude. Each throws when the control function does not answer, or answers what does not read.
 */
export interface ContextPort {
  lookUp(key: string): Promise<TicketLookup>;
  readRepository(ask: RepositoryAsk): Promise<RepositoryGrant>;
}

/** POST /runs/ticket's answer, checked. */
export function checkLookup(said: unknown): TicketLookup {
  if (isRecord(said) && typeof said.card === "string") return { card: said.card };
  if (isRecord(said) && typeof said.refused === "string") return { refused: said.refused.slice(0, 1_000) };
  throw new Error("The control function's answer to a lookup does not read");
}

/** POST /runs/repository's answer, checked: a grant with an address, a ref and a token, or a refusal. */
export function checkGrant(said: unknown): RepositoryGrant {
  if (isRecord(said) && typeof said.refused === "string") return { refused: said.refused.slice(0, 1_000) };
  if (!isRecord(said) || !isRecord(said.ref)) throw new Error("The control function's answer to a read does not read");
  const { name, owner, repo, cloneUrl, token, expiresAt, ref } = said;
  if (typeof name !== "string" || !NAME.test(name) || typeof owner !== "string" || !NAME.test(owner) || typeof repo !== "string" || !NAME.test(repo)) {
    throw new Error("The control function's answer to a read names no repository");
  }
  if (typeof cloneUrl !== "string" || typeof token !== "string" || token === "") throw new Error("The control function's answer to a read gives no address or token");
  const pull = ref.pull;
  const branch = ref.branch;
  const checked =
    typeof pull === "number" && Number.isSafeInteger(pull) && pull > 0
      ? { pull }
      : typeof branch === "string" && BRANCH.test(branch) && !branch.startsWith("-")
        ? { branch }
        : null;
  if (checked === null) throw new Error("The control function's answer to a read gives no ref");
  return { name, owner, repo, cloneUrl, ref: checked, token, expiresAt: String(expiresAt ?? "") };
}

/**
 * What Security's work says to the control function besides an input and a result
 * (packages/core/src/security/tasks.ts): a scan and the gathering of the vulnerability data,
 * with a task's token, and a coding run's check of its own change before the pull request,
 * with the run's.
 */
export interface SecurityCalls {
  /**
   * Where to upload one thing of exactly this size: a scan's report or its inventory, a piece
   * of the data, one repository's matches (ScanUpload, AdvisoriesUpload). The upload must send
   * that many bytes with that content type. Null when the control function gives no address.
   */
  uploadFor(what: { what: string; bytes: number } & Record<string, unknown>): Promise<SignedUpload | null>;
  /**
   * Says something as the work goes (/runs/security). The answer as sent, unchecked: whoever
   * asks reads it. Throws when the control function does not take it.
   */
  say(note: unknown): Promise<unknown>;
}

const FUNCTION_URL = /^https:\/\/[a-z0-9]+\.lambda-url\.[a-z0-9-]+\.on\.aws$/;
/**
 * The API's address on an install's own network (docker compose) or in its cluster (its Service on
 * Kubernetes): a scheme and a host, such as http://api:8080 or http://autopilot-api:8080.
 */
const NETWORK_URL = /^https?:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;

/**
 * Whether the worker was started by a launcher without AWS, which says so: the docker runtime's or
 * the kubernetes runtime's (packages/connectors/src/docker.ts, kubernetes.ts).
 */
const onDocker = (env: Readonly<Record<string, string | undefined>>) => env.AUTOPILOT_RUNTIME === "docker" || env.AUTOPILOT_RUNTIME === "kubernetes";

/**
 * The run token is sent only to an address that has the shape of a Lambda function URL; on the
 * docker and kubernetes runtimes, to the API's address on the install's own network, which its launcher gives.
 */
export function isControlUrl(url: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return FUNCTION_URL.test(url) || (onDocker(env) && NETWORK_URL.test(url));
}

/**
 * An address the bucket signed: S3's, or on the docker runtime the API's own `/files/` route at
 * the control address (packages/connectors/src/file-store.ts). Nothing is uploaded or downloaded
 * anywhere else.
 */
export function isBucketUrl(url: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (UPLOAD_URL.test(url)) return true;
  if (!onDocker(env)) return false;
  const control = (env.AUTOPILOT_CONTROL_URL ?? "").replace(/\/+$/, "");
  return control !== "" && isControlUrl(control, env) && url.startsWith(`${control}/files/`);
}

/** An address a worker may download from: https, or the bucket's own on the docker runtime. */
export const isDownloadUrl = (url: string): boolean => url.startsWith("https://") || isBucketUrl(url);

const RETRY_DELAYS_MS = [2_000, 6_000, 15_000];
/** One try's longest wait for an answer, when there is time for it. */
const TRY_MS = 30_000;
/** After a stop: the shortest try worth starting, and the longest wait before another. */
const STOPPED_MIN_TRY_MS = 1_000;
const STOPPED_RETRY_DELAY_MS = 500;

type ClientOptions = {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /**
   * When every call has to have ended (epoch milliseconds), or null while there is no such
   * time: after a stop, ECS kills the task soon (see STOP_BUDGET_MS in runner.ts). No try runs
   * past it, and no retry starts that could not end by it.
   */
  until?: () => number | null;
  /**
   * Aborted at the stop's deadline (see main.ts). A call under way then ends there, even one
   * begun before the stop with its usual time limit.
   */
  deadline?: AbortSignal;
  now?: () => number;
  /**
   * Whose Claude plan the task's Claude Code uses, as the control function told it (Team, step 3):
   * handed in with the result and each live reading of the plan, so each plan's usage is told apart.
   */
  claudePlan?: ClaudePlan | null;
};

/** A result or a reading with whose plan it is, when the task was told. */
function withPlan<T>(body: T, options: ClientOptions): T {
  const plan = options.claudePlan;
  return plan && isRecord(body) ? ({ ...body, claudePlan: plan } as T) : body;
}

/** What POST /runs/ask/close said: closed, or the answer taken first when it says which. */
function closedBy(said: unknown): boolean | TakenFirst {
  if (!isRecord(said)) return false;
  if (said.closed === true) return true;
  return said.answer !== undefined && said.answer !== null ? { answer: said.answer } : false;
}

export function controlClient(
  baseUrl: string,
  runToken: string,
  options: ClientOptions = {},
): ControlPort &
  UploadPort &
  SessionPort &
  ScreenshotPort &
  ResumePort &
  ArchivePort &
  ExplanationPort &
  BaseFailuresPort &
  ContextPort &
  FilesPort &
  Pick<SecurityCalls, "say"> {
  const call = caller(baseUrl, runToken, options);
  return {
    lookUp: async (key) => checkLookup(await call<unknown>("/runs/ticket", { key })),
    readRepository: async (ask) => checkGrant(await call<unknown>("/runs/repository", ask)),
    // Signed addresses come back: the answer is the runner's alone (ticket-files.ts).
    ticketFiles: async (ticket) => readTicketFilesAnswer(await call<unknown>("/runs/files", ticket === undefined ? {} : { ticket })),
    readBase: async (commit) => {
      try {
        const said = await call<unknown>("/runs/base-failures", { commit });
        return isRecord(said) ? readBaseUnits(said.units) : null;
      } catch {
        return null;
      }
    },
    keepBase: async (commit, units) => {
      try {
        await call<unknown>("/runs/base-failures", { commit, units });
      } catch {
        // Not kept: the next run on this commit checks the base itself.
      }
    },
    // A coding run's check of its own change (steps/pull-check.ts). It uploads nothing: its
    // /runs/upload is the transcript's.
    say: (note) => call<unknown>("/runs/security", note),
    openAsk: async (ask) => {
      await call<unknown>("/runs/ask", ask);
    },
    closeAsk: async (askId) => closedBy(await call<unknown>("/runs/ask/close", { askId })),
    parkAsk: async (askId) => closedBy(await call<unknown>("/runs/ask/close", { askId, park: true })),
    // The session asks every few seconds, so one try each: the next look is the retry.
    answer: async (askId) => {
      const said = await call<unknown>(`/runs/answer?ask=${encodeURIComponent(askId)}`, undefined, POLL);
      return isRecord(said) ? (said.answer ?? null) : null;
    },
    messages: async (after) => {
      const said = await call<unknown>(`/runs/messages?after=${Math.max(0, Math.trunc(after))}`, undefined, POLL);
      return isRecord(said) && Array.isArray(said.messages) ? said.messages : [];
    },
    input: async () => {
      // Says what it takes of the changes people asked for: a control function from before
      // workers said reads no body here, and sends what every worker takes.
      const read = await call<unknown>("/runs/input", { requested: REQUESTED_TAKES });
      // A coding run's protected paths and tests come with it: a run cannot go on without them.
      if (!takeRepositories(read)) {
        throw new Error("The control function gave no repositories with the input: Autopilot was being updated as the run started. Start it again.");
      }
      return checkWorkerInput(read);
    },
    limit: async (reading, seen) => {
      await call<unknown>("/runs/limit", withPlan({ reading, signIn: seen }, options), LIVE);
    },
    token: async () => {
      const access = await call<unknown>("/runs/token");
      if (!isRecord(access) || typeof access.token !== "string" || !access.token) {
        throw new Error("The control function returned no GitHub token");
      }
      return { token: access.token, expiresAt: String(access.expiresAt ?? "") };
    },
    result: async (result) => {
      await call<unknown>("/runs/result", withPlan(result, options));
    },
    openPull: async (pull) => {
      let said: unknown;
      try {
        said = await call<unknown>("/runs/pull", pull);
      } catch (error) {
        // A control function from before it opened pull requests has no such call, and one that
        // cannot take a body this big: the worker opens it itself, as it did then.
        if (error instanceof HttpError && (error.status === 404 || error.status === 413)) return null;
        throw error;
      }
      if (!isRecord(said) || typeof said.url !== "string" || !/^https:\/\/github\.com\//.test(said.url) || typeof said.number !== "number") {
        throw new Error("The control function did not say which pull request it opened");
      }
      return { url: said.url, number: said.number, as: said.as === "person" ? "person" : "app" };
    },
    explained: async (told) => {
      await call<unknown>("/runs/explanation", told);
    },
    reviewed: async (kept) => {
      await call<unknown>("/runs/review", kept);
    },
    skillCopy: async (copy) => {
      try {
        const said = await call<unknown>("/runs/skill-copy", { copy });
        return isRecord(said) ? (said.copy ?? null) : null;
      } catch {
        return null;
      }
    },
    uploadUrl: () => askUploadUrl(call),
    keepSession: async (kept) => {
      let answer: unknown;
      try {
        answer = await call<unknown>("/runs/resume", kept);
      } catch {
        return null;
      }
      if (!isRecord(answer) || typeof answer.session !== "string" || !isBucketUrl(answer.session)) return null;
      const { patch } = answer;
      if (kept.patch === null ? patch !== null : typeof patch !== "string" || !isBucketUrl(patch)) return null;
      return { session: answer.session, patch: patch as string | null };
    },
    archiveUrl: async (runId, bytes) => {
      let answer: unknown;
      try {
        answer = await call<unknown>("/runs/archive", { runId, bytes });
      } catch {
        return null;
      }
      return isRecord(answer) && typeof answer.url === "string" && isBucketUrl(answer.url) ? answer.url : null;
    },
    screenshotUrls: async (shots) => {
      let answer: unknown;
      try {
        answer = await call<unknown>("/runs/screenshots", { shots });
      } catch {
        return null;
      }
      if (!isRecord(answer) || !Array.isArray(answer.uploads) || answer.uploads.length !== shots.length) return null;
      const urls: string[] = [];
      for (const [i, upload] of answer.uploads.entries()) {
        if (!isRecord(upload) || upload.n !== shots[i]!.n) return null;
        if (typeof upload.url !== "string" || !isBucketUrl(upload.url)) return null;
        urls.push(upload.url);
      }
      return urls;
    },
  };
}

/**
 * Puts in force the repositories that came with an input, as Settings has them now: the tests
 * this worker runs and the paths it protects go by them (core's repositories()). False when the
 * input brought none, as from a control function older than this worker.
 */
export function takeRepositories(input: unknown): boolean {
  if (!isRecord(input) || !Array.isArray(input.repositories)) return false;
  const checked = checkRepositories(input.repositories);
  if (!checked.ok) return false;
  setRepositories(checked.value);
  return true;
}

export function taskControlClient(
  baseUrl: string,
  token: string,
  options: ClientOptions = {},
): TaskControlPort & UploadPort & SecurityCalls {
  const call = caller(baseUrl, token, options);
  return {
    input: async () => {
      const read = await call<unknown>("/runs/input");
      takeRepositories(read);
      return read;
    },
    token: async () => {
      const access = await call<unknown>("/runs/token");
      if (!isRecord(access) || typeof access.token !== "string" || !access.token) {
        throw new Error("The control function returned no GitHub token");
      }
      return { token: access.token, expiresAt: String(access.expiresAt ?? "") };
    },
    result: async (result) => {
      await call<unknown>("/runs/result", withPlan(result, options));
    },
    uploadUrl: () => askUploadUrl(call),
    uploadFor: async (what) => {
      let answer: unknown;
      try {
        answer = await call<unknown>("/runs/upload", what);
      } catch {
        return null;
      }
      // An address for another size than the one asked for would be refused by the bucket.
      if (!isRecord(answer) || typeof answer.url !== "string" || !isBucketUrl(answer.url)) return null;
      if (typeof answer.contentType !== "string" || !answer.contentType || answer.bytes !== what.bytes) return null;
      return { url: answer.url, contentType: answer.contentType, bytes: what.bytes };
    },
    say: (note) => call<unknown>("/runs/security", note),
  };
}

/** Only an address on S3 is used: the transcript and the screenshots go nowhere else. */
const UPLOAD_URL = /^https:\/\/[a-z0-9.-]+\.s3[a-z0-9.-]*\.amazonaws\.com\//;

async function askUploadUrl(
  call: <T>(path: string, body?: unknown, how?: CallOptions) => Promise<T>,
): Promise<{ url: string; contentType: string } | null> {
  let answer: unknown;
  try {
    answer = await call<unknown>("/runs/upload");
  } catch {
    return null;
  }
  if (!isRecord(answer) || typeof answer.url !== "string" || !isBucketUrl(answer.url)) return null;
  const contentType = typeof answer.contentType === "string" ? answer.contentType : "application/x-ndjson";
  return { url: answer.url, contentType };
}

/** How one call is made: a read (GET), and whether it is tried once only, within a shorter time. */
interface CallOptions {
  method?: "GET" | "POST";
  once?: boolean;
  timeoutMs?: number;
}

/** A live reading: sent once, quickly; the result hands it in again. */
const LIVE: CallOptions = { once: true, timeoutMs: 10_000 };

/** A session's look at its answer or its messages: a read, tried once, quickly. */
const POLL: CallOptions = { method: "GET", once: true, timeoutMs: 10_000 };

/**
 * POST /runs/claude-token: the run's person's own Claude token (claude-token.ts), asked for once,
 * at start, with the run's token or a test's. The answer goes back as it came, to be checked
 * there; nothing here keeps or logs it.
 */
export function askClaudeToken(baseUrl: string, token: string, options: ClientOptions = {}): Promise<unknown> {
  return caller(baseUrl, token, options)<unknown>(CLAUDE_TOKEN_ROUTE, {});
}

function caller(baseUrl: string, runToken: string, options: ClientOptions) {
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const until = () => options.until?.() ?? null;

  async function call<T>(path: string, body?: unknown, how: CallOptions = {}): Promise<T> {
    const method = how.method ?? "POST";
    const tryMs = how.timeoutMs ?? TRY_MS;
    let failed: unknown;
    for (let attempt = 0; ; attempt++) {
      const by = until();
      // Past the stop's deadline nothing starts, a first try included: the task is being killed.
      if (options.deadline?.aborted === true || (by !== null && by <= now())) {
        throw failed ?? new Error(`${path} was not called: the stop's deadline has passed`);
      }
      // A stop that came during a wait between tries may leave no time for another.
      if (attempt > 0 && by !== null && by - now() < STOPPED_MIN_TRY_MS) throw failed;
      // No try outlasts the deadline: its time limit ends there, and so does the deadline's signal.
      const timeoutMs = by === null ? tryMs : Math.max(1, Math.min(tryMs, by - now()));
      try {
        return await requestJson<T>(
          "The control function",
          `${baseUrl}${path}`,
          method === "GET"
            ? { method, headers: { authorization: `Bearer ${runToken}` } }
            : {
                method,
                headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
                body: body === undefined ? "" : JSON.stringify(body),
              },
          { fetchImpl: options.fetchImpl, timeoutMs, signal: options.deadline },
        );
      } catch (error) {
        // A refusal will be the same next time. A network error or a 5xx may not be.
        const refused =
          error instanceof HttpError && error.status < 500 && error.status !== 429;
        const delay = how.once ? undefined : RETRY_DELAYS_MS[attempt];
        if (refused || delay === undefined) throw error;
        failed = error;
        // After a stop, another try only if it can still end in time, and soon.
        const end = until();
        if (end === null) {
          await sleep(delay);
          continue;
        }
        const wait = Math.min(delay, STOPPED_RETRY_DELAY_MS);
        if (now() + wait + STOPPED_MIN_TRY_MS > end) throw error;
        await sleep(wait);
      }
    }
  }
  return call;
}

const fail = (what: string): never => {
  throw new Error(`The control function sent an unusable run: ${what}`);
};

const NAME = /^[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9._\/-]+$/;

/** A coding run's input or a planning run's, each checked as its own kind. */
export function checkWorkerInput(value: unknown): WorkerInput {
  if (isRecord(value) && value.kind !== undefined) return checkPlanInput(value);
  return checkRunInput(value);
}

/** The input of a planning run: the ticket, and the repositories to read (all of those in Settings). */
export function checkPlanInput(value: unknown): PlanInput {
  if (!isRecord(value) || value.kind !== "plan") return fail("an unknown kind of run");
  const { issue, repos, github } = value;
  if (typeof value.runId !== "string" || !value.runId) return fail("no run id");
  if (!isRecord(issue) || !isRecord(github)) return fail("a part is missing");
  for (const field of ["id", "key", "title", "url"] as const) {
    if (typeof issue[field] !== "string" || !issue[field]) return fail(`issue.${field}`);
  }
  if (typeof github.token !== "string" || !github.token) return fail("no GitHub token");
  if (!Array.isArray(repos) || repos.length === 0 || repos.length > MAX_PLAN_PARTS) {
    return fail("the repositories to read");
  }
  const read: PlanRepo[] = [];
  for (const repo of repos) {
    if (!isRecord(repo)) return fail("a repository");
    for (const field of ["key", "owner", "name", "cloneUrl", "defaultBranch"] as const) {
      if (typeof repo[field] !== "string" || !repo[field]) return fail(`repos.${field}`);
    }
    // The name becomes a folder, and the branch an argument of git.
    if (!NAME.test(repo.owner as string) || !NAME.test(repo.name as string)) return fail("repos.name");
    if ((repo.name as string).startsWith(".")) return fail("repos.name");
    if (!BRANCH.test(repo.defaultBranch as string) || (repo.defaultBranch as string).startsWith("-")) {
      return fail("repos.defaultBranch");
    }
    // One of the repositories in force, as the input brought them, each once.
    if (!REPO_KEY.test(repo.key as string) || !repoByKey(repo.key as string)) return fail("repos.key");
    if (read.some((seen) => seen.key === repo.key)) return fail("a repository is named twice");
    if (read.some((seen) => seen.name.toLowerCase() === (repo.name as string).toLowerCase())) {
      return fail("a repository is named twice");
    }
    read.push({
      key: repo.key as string,
      owner: repo.owner as string,
      name: repo.name as string,
      what: typeof repo.what === "string" ? repo.what : "",
      cloneUrl: repo.cloneUrl as string,
      defaultBranch: repo.defaultBranch as string,
    });
  }
  return {
    kind: "plan",
    runId: value.runId,
    issue: {
      id: issue.id as string,
      key: issue.key as string,
      title: issue.title as string,
      description: typeof issue.description === "string" ? issue.description : "",
      url: issue.url as string,
    },
    repos: read,
    github: { token: github.token, expiresAt: String(github.expiresAt ?? "") },
    ...((chosen) => (chosen ? { chosen } : {}))(checkChosen(value.chosen, read)),
  };
}

/**
 * The person's pick for the repository check: only repositories the run was given, in their
 * order. Left out when it is not one: the check then decides by itself.
 */
function checkChosen(value: unknown, repos: readonly PlanInput["repos"][number][]): PlanInput["chosen"] {
  if (!isRecord(value) || !Array.isArray(value.repos) || typeof value.by !== "string") return undefined;
  const picked = new Set(value.repos.filter((repo): repo is string => typeof repo === "string"));
  const keys = repos.filter((repo) => picked.has(repo.key)).map((repo) => repo.key);
  const words = typeof value.words === "string" && value.words.trim() !== "" ? value.words.trim().slice(0, 4_000) : undefined;
  if (keys.length === 0 && words === undefined) return undefined;
  return { repos: keys, ...(words !== undefined ? { words } : {}), by: value.by.slice(0, 40) };
}

/** A coding run's part of a plan. Its texts go into a prompt and a pull request, nowhere else. */
function checkPartOfPlan(value: unknown): PartOfPlan {
  if (!isRecord(value)) return fail("plan");
  const { part, of, task, others, outside } = value;
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);
  if (!whole(part) || !whole(of) || part < 1 || part > of || of > MAX_PLAN_PARTS) return fail("plan.part");
  if (typeof task !== "string" || !task.trim()) return fail("plan.task");
  if (!Array.isArray(others) || others.length > MAX_PLAN_PARTS) return fail("plan.others");
  const read: OtherPart[] = [];
  for (const other of others) {
    if (!isRecord(other) || !whole(other.part) || other.part < 1 || other.part > of) {
      return fail("plan.others");
    }
    if (typeof other.repo !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(other.repo)) {
      return fail("plan.others.repo");
    }
    if (typeof other.task !== "string") return fail("plan.others.task");
    const entry: OtherPart = { part: other.part, repo: other.repo, task: other.task };
    if (other.pullUrl !== undefined) {
      // Only a pull request of that very repository is passed on as a link.
      const prefix = `https://github.com/${other.repo}/pull/`.toLowerCase();
      const url = typeof other.pullUrl === "string" ? other.pullUrl : "";
      if (!url.toLowerCase().startsWith(prefix) || !/^[1-9]\d{0,8}$/.test(url.slice(prefix.length))) {
        return fail("plan.others.pullUrl");
      }
      entry.pullUrl = url;
    }
    if (typeof other.diff === "string") {
      entry.diff = other.diff;
      if (other.diffCut === true) entry.diffCut = true;
    }
    read.push(entry);
  }
  const askAbout = Array.isArray(value.askAbout)
    ? value.askAbout.filter((item): item is string => typeof item === "string" && item.trim() !== "").slice(0, 8)
    : [];
  return {
    part,
    of,
    task,
    ...(askAbout.length > 0 ? { askAbout } : {}),
    others: read,
    outside: Array.isArray(outside)
      ? outside.filter((item): item is string => typeof item === "string").slice(0, 20)
      : [],
  };
}

/** Even an answer from our own control function is checked before it steers git. */
export function checkRunInput(value: unknown): RunInput {
  if (!isRecord(value)) return fail("not an object");
  const { issue, repo, github, author } = value;
  if (typeof value.runId !== "string" || !value.runId) return fail("no run id");
  if (!isRecord(issue) || !isRecord(repo) || !isRecord(github) || !isRecord(author)) {
    return fail("a part is missing");
  }
  for (const field of ["id", "key", "title", "url"] as const) {
    if (typeof issue[field] !== "string" || !issue[field]) return fail(`issue.${field}`);
  }
  for (const field of ["owner", "name", "cloneUrl", "defaultBranch"] as const) {
    if (typeof repo[field] !== "string" || !repo[field]) return fail(`repo.${field}`);
  }
  if (!NAME.test(repo.owner as string)) return fail("repo.owner");
  if (!NAME.test(repo.name as string)) return fail("repo.name");
  if (!BRANCH.test(repo.defaultBranch as string)) return fail("repo.defaultBranch");
  if ((repo.defaultBranch as string).startsWith("-")) return fail("repo.defaultBranch");
  if (!isAutopilotBranch(value.branch)) return fail("the branch is not an autopilot branch");
  if (typeof github.token !== "string" || !github.token) return fail("no GitHub token");
  if (typeof author.name !== "string" || typeof author.email !== "string") return fail("author");
  // git refuses to commit without a name and an address.
  if (!author.name.trim() || !author.email) return fail("author");
  if (/[<>\n\r]/.test(author.name) || /[<>\n\r\s]/.test(author.email)) return fail("author");
  return {
    runId: value.runId,
    issue: {
      id: issue.id as string,
      key: issue.key as string,
      title: issue.title as string,
      description: typeof issue.description === "string" ? issue.description : "",
      url: issue.url as string,
    },
    repo: {
      owner: repo.owner as string,
      name: repo.name as string,
      cloneUrl: repo.cloneUrl as string,
      defaultBranch: repo.defaultBranch as string,
    },
    branch: value.branch,
    github: { token: github.token, expiresAt: String(github.expiresAt ?? "") },
    author: { name: author.name, email: author.email },
    ...(value.plan === undefined ? {} : { plan: checkPartOfPlan(value.plan) }),
    ...(value.tools === undefined ? {} : { tools: checkTools(value.tools) }),
    ...(value.continues === undefined ? {} : { continues: checkPullNumber(value.continues) }),
    ...(value.requested === undefined ? {} : { requested: checkRequested(value.requested) }),
    ...runPageOf(value.runPage, issue.key as string),
    ...resumeOf(value.resume, value.runId),
    ...resumeSharedOf(value.resumeShared, value.runId, value.resume),
    ...savedOf(value.saved, value.continues),
    ...historyOf(value.history),
    ...afreshOf(value.afresh, value.runId),
    ...skillsOf(value.skills),
    // Whose settings those are, and whether the ticket's own pick chose the author (RunInput.settingsOf).
    ...(typeof value.settingsOf === "string" && /^[0-9a-f]{12}$/.test(value.settingsOf) ? { settingsOf: value.settingsOf } : {}),
    ...(value.authorPicked === true ? { authorPicked: true as const } : {}),
    // What the run may find out beyond its repository (run-context.ts): what does not read is left out.
    ...withList("linked", readLinked(value.linked)),
    ...withList("others", readOthers(value.others)),
  };
}

/** A list of the input, left out when it is. */
function withList<K extends string, T>(key: K, list: T[] | undefined): { [P in K]?: T[] } {
  return (list === undefined ? {} : { [key]: list }) as { [P in K]?: T[] };
}

/**
 * The repository's settings for skills and the ticket's pick (RunInput.skills), as the control
 * function gives them. What cannot be read is left out, and the run goes by defaultRunSkills.
 */
function skillsOf(value: unknown): { skills?: RunSkills } {
  const skills = readRunSkills(value);
  return skills ? { skills } : {};
}

/** The ticket's history (RunInput.history), as the control function gives it: what cannot be read is left out. */
function historyOf(value: unknown): { history?: TicketHistory } {
  const history = readHistory(value);
  return history ? { history } : {};
}

/** Why the run before is not gone on from (RunInput.afresh): a run id and a few words, or nothing. */
function afreshOf(value: unknown, runId: string): { afresh?: { runId: string; why: string } } {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || value.runId === runId) return {};
  if (typeof value.why !== "string" || value.why.trim() === "" || value.why.length > 200) return {};
  return { afresh: { runId: value.runId, why: value.why.trim() } };
}

/**
 * The commit of the work an earlier run saved to the branch (RunInput.saved). Never beside
 * `continues`: that branch is an open pull request's. One that is not a commit is no input.
 */
function savedOf(value: unknown, continues: unknown): { saved?: string } {
  if (value === undefined) return {};
  if (typeof value !== "string" || !COMMIT_SHA.test(value) || continues !== undefined) return fail("saved");
  return { saved: value };
}

/** What Claude asked and how the person answered, as a resume point gives it: left out unless the answer fits the ask. */
function answeredOf(value: unknown): { answered?: NonNullable<ResumePoint["answered"]> } {
  if (!isRecord(value)) return {};
  const ask = readAsk(value.ask);
  const record = ask === null ? null : readAnswerRecord(value.record, ask);
  return ask !== null && record !== null ? { answered: { ask, record } } : {};
}

/**
 * Where the run picks up a kept session (core's resume.ts), as the control function gives it:
 * each address must be S3's. One that is not as expected is left out, and the run starts
 * afresh, as it would without one.
 */
function resumeOf(value: unknown, runId: string): { resume?: ResumePoint } {
  if (!isRecord(value) || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || value.runId === runId) return {};
  const kept = readKeptSession(value);
  if (typeof kept === "string") return {};
  const url = (file: unknown) => (isRecord(file) && typeof file.url === "string" && isBucketUrl(file.url) ? file.url : null);
  const session = url(value.session);
  const patch = kept.patch === null ? null : url(value.patch);
  if (session === null || (kept.patch !== null && patch === null)) return {};
  return {
    resume: {
      runId: value.runId,
      ...kept,
      session: { ...kept.session, url: session },
      patch: kept.patch === null || patch === null ? null : { ...kept.patch, url: patch },
      ...answeredOf(value.answered),
      ...(typeof value.at === "string" && !Number.isNaN(Date.parse(value.at)) ? { at: value.at } : {}),
    },
  };
}

/**
 * The run whose last save on the shared disk the run picks up (RunInput.resumeShared), never
 * beside a kept session to download. One that is not as expected is left out, and the run
 * starts afresh, as it would without one.
 */
function resumeSharedOf(value: unknown, runId: string, resume: unknown): { resumeShared?: SharedResume } {
  if (resume !== undefined || !isRecord(value)) return {};
  if (typeof value.runId !== "string" || !RUN_ID.test(value.runId) || value.runId === runId) return {};
  return { resumeShared: { runId: value.runId, ...answeredOf(value.answered) } };
}

/**
 * The ticket's page in the web app, as the control function writes it: https, the web app's
 * address and `/run/<the ticket's key>`, nothing more. It only goes into the pull request as a
 * link, so one that is not so is left out, and the run goes on.
 */
function runPageOf(value: unknown, key: string): { runPage?: string } {
  if (typeof value !== "string" || value.length > 300) return {};
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return {};
  }
  const plain =
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname === `/run/${key}` &&
    /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(key) &&
    url.href === value;
  return plain ? { runPage: value } : {};
}

/**
 * How much of what people asked of the pull request this worker takes: it says so as it asks
 * for its input, and holds the input to it (checkRequested), so the two cannot drift apart.
 */
export const REQUESTED_TAKES: Readonly<RequestedTakes> = REQUESTED_WIDE;

/**
 * What people asked of the pull request a run adds to: at most REQUESTED_TAKES.texts texts, each
 * within REQUESTED_TAKES.chars. They go into a prompt as data, and nowhere else.
 */
function checkRequested(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > REQUESTED_TAKES.texts) return fail("requested");
  return value.map((text) =>
    typeof text === "string" && text.length <= REQUESTED_TAKES.chars ? text : fail("requested"),
  );
}

/** The open pull request a run adds to, by its number: a whole number from 1. */
function checkPullNumber(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fail("continues");
}

const TOOL_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * A server's token key as Settings writes it: the server's id, "@", and the origin the token
 * was saved for (see tokenOrigin in mcp.ts). A bare id is still taken: such a token names no
 * origin, so Claude Code is never given it.
 */
const TOKEN_KEY = /^[a-z0-9][a-z0-9-]{0,39}@https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/** The MCP servers a run may use. A server that is not as expected ends the run here. */
export function checkTools(value: unknown): RunTool[] {
  if (!Array.isArray(value) || value.length > 20) return fail("tools");
  return value.map((tool) => {
    if (!isRecord(tool) || typeof tool.id !== "string" || !TOOL_ID.test(tool.id)) return fail("tools");
    if (typeof tool.url !== "string" || !/^https:\/\/[^\s]{1,500}$/.test(tool.url)) return fail("tools");
    if (tool.access !== "read" && tool.access !== "write") return fail("tools");
    const key = tool.tokenKey;
    if (key !== null && (typeof key !== "string" || !(TOKEN_KEY.test(key) || TOOL_ID.test(key)))) return fail("tools");
    return { id: tool.id, url: tool.url, access: tool.access, tokenKey: key };
  });
}
