import {
  DRAFT_LIMITS,
  head,
  isRecord,
  judgeDraft,
  mapTitleToRepo,
  redact,
  repoByKey,
  repoFullName,
  type DraftClaims,
  type DraftFields,
  type DraftGap,
  type DraftInput,
  type DraftRepo,
  type RepoKey,
  type TicketDraft,
} from "@autopilot/core";
import { safeReason } from "../errors";
import { keepTaskUsage } from "../usage-rollup";
import { json, type HttpResponse } from "../http";
import type { Deps } from "../ports";
import {
  DRAFT_BUSY,
  DraftBusy,
  NO_BUCKET,
  changeDraft,
  oneLine,
  plainText,
  readDraft,
  type ChangedDraft,
  type DraftRecord,
} from "../web/tickets/record";
import type { TaskCall } from "./index";

/**
 * A ticket draft: the worker's calls to the control function.
 *
 * The task reads the repositories its token names, with a GitHub token that can only read,
 * and reports the draft. It pushes nothing and keeps no transcript. What it reports was
 * written by an agent that read the person's words and the code, so every text is checked,
 * cut to its limit and cleaned of anything shaped like a credential before it is kept.
 */
export async function handleDraftTask(call: TaskCall<DraftClaims>): Promise<HttpResponse> {
  switch (call.route) {
    case "/runs/input":
      return await draftInput(call);
    case "/runs/result":
      return await draftResult(call);
    case "/runs/token":
      return json(403, { error: "a draft pushes nothing" });
    case "/runs/upload":
      return json(404, { error: "a draft keeps no transcript" });
  }
}

const INPUT = "draft input";
const RESULT = "draft result";

/** The draft the token names, or the answer when there is none to work on. */
async function draftFor(claims: DraftClaims, deps: Deps, what: string): Promise<DraftRecord | HttpResponse> {
  const objects = deps.ui.tickets.drafts;
  if (!objects) return json(409, { error: NO_BUCKET });
  let record: DraftRecord | null;
  try {
    record = await readDraft(objects, claims.runId);
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(what, `the draft could not be read: ${safeReason(error)}`);
    return json(502, { error: "the draft could not be read" });
  }
  if (!record) return json(404, { error: "no such draft" });
  return record;
}

const isResponse = (value: DraftRecord | HttpResponse): value is HttpResponse => "statusCode" in value;

async function draftInput({ claims, deps }: TaskCall<DraftClaims>): Promise<HttpResponse> {
  const record = await draftFor(claims, deps, INPUT);
  if (isResponse(record)) return record;
  if (record.state !== "drafting") return json(409, { error: "the draft is over" });
  const names = record.request.repos.flatMap((key) => {
    const target = repoByKey(key);
    return target ? [repoFullName(target)] : [];
  });
  if (names.length !== claims.repos.length || !names.every((name) => claims.repos.includes(name))) {
    return json(403, { error: "the token names other repositories" });
  }

  const access = await readAccess(record.request.repos, deps);
  if (typeof access === "string") {
    // The task cannot go on. The screen says why at once, instead of when the task gives up.
    const failed = {
      state: "failed",
      error: `The draft could not read the repositories: ${access}.`,
      endedAt: deps.now(),
    } as const;
    await changeDraft(deps, deps.ui.tickets.drafts!, record.id, (now) =>
      now.state === "drafting" ? { ...now, ...failed, launching: undefined } : null,
    ).catch(() => undefined);
    deps.recent.note(INPUT, `refused draft ${record.id}: ${access}`);
    return json(409, { error: access });
  }
  const ticket = record.request.ticket;
  const input: DraftInput = {
    kind: "draft",
    draftId: record.id,
    text: record.request.text,
    figmaUrl: record.request.figmaUrl,
    ticket: ticket ? { key: ticket.key, title: ticket.title, description: ticket.description } : null,
    picked: record.request.picked,
    repos: access.repos,
    github: access.github,
  };
  return json(200, input);
}

/**
 * One token that reads the draft's repositories and writes to none, and where each one is.
 * A string says why there is none.
 */
export async function readAccess(
  keys: readonly RepoKey[],
  deps: Deps,
): Promise<Pick<DraftInput, "repos" | "github"> | string> {
  const targets = keys.flatMap((key) => {
    const target = repoByKey(key);
    return target ? [target] : [];
  });
  if (targets.length === 0) return "it names no repository";
  const app = await deps.githubApp();
  let installationId: number | null = null;
  for (const target of targets) {
    const id = await app.repoInstallationId(target.owner, target.name);
    if (id === null) return `the GitHub App is not installed on ${target.name}`;
    // One token covers one installation. The repositories are one organisation's.
    if (installationId !== null && id !== installationId) {
      return "the repositories are not in one installation of the GitHub App";
    }
    installationId = id;
  }
  const github = await app.createRepoToken(
    installationId!,
    targets.map((target) => target.name),
    "read",
  );
  const repos: DraftInput["repos"] = [];
  for (const target of targets) {
    const info = await deps.repo(github.token, target.owner, target.name).info();
    repos.push({
      key: target.key,
      owner: target.owner,
      name: target.name,
      what: target.what,
      cloneUrl: info.cloneUrl,
      defaultBranch: info.defaultBranch,
    });
  }
  return { repos, github };
}

async function draftResult({ claims, body, deps }: TaskCall<DraftClaims>): Promise<HttpResponse> {
  // What Claude Code used is added up once, whatever becomes of the draft: by repository when it read one.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: claims.repos.length === 1 ? claims.repos[0]! : null });
  const record = await draftFor(claims, deps, RESULT);
  if (isResponse(record)) return record;
  // Told once already: a worker that tries again after a lost answer changes nothing.
  if (record.state !== "drafting") return json(200, { ok: true, repeated: true });
  const report = reportOf(record, body);

  // What the draft says now: the request that started the task may be writing it too.
  let changed: ChangedDraft | null;
  try {
    changed = await changeDraft(deps, deps.ui.tickets.drafts!, record.id, (now) =>
      now.state === "drafting" ? { ...now, endedAt: deps.now(), ...report.change, launching: undefined } : null,
    );
  } catch (error) {
    // A failure the worker may try again.
    deps.recent.note(RESULT, `draft ${record.id} was not kept: ${safeReason(error)}`);
    return error instanceof DraftBusy
      ? json(503, { error: DRAFT_BUSY })
      : json(502, { error: "the draft could not be kept" });
  }
  if (changed === null) return json(404, { error: "no such draft" });
  if (!changed.written) return json(200, { ok: true, repeated: true });
  deps.recent.note(RESULT, report.note);
  return report.answer;
}

/** What a task's report does to its draft, what is noted, and what the task is told. */
function reportOf(
  record: DraftRecord,
  body: unknown,
): { change: Pick<DraftRecord, "state" | "error" | "draft">; note: string; answer: HttpResponse } {
  if (isRecord(body) && body.status === "failed") {
    const said = typeof body.summary === "string" ? clean(body.summary, 600) : "";
    return {
      change: { state: "failed", error: said || "The draft failed." },
      note: `draft ${record.id} failed`,
      answer: json(200, { ok: true }),
    };
  }

  const read = readReport(body, record.request.repos);
  if (typeof read === "string") {
    return {
      change: { state: "failed", error: `The draft came back in a shape that cannot be used: ${read}.` },
      note: `draft ${record.id} was refused: ${read}`,
      answer: json(400, { error: read }),
    };
  }

  const fields: DraftFields = { ...read.fields, figmaUrl: record.request.figmaUrl };
  const ticket = record.request.ticket;
  const judged = judgeDraft(fields, ticket ? { stateType: ticket.stateType, children: ticket.children } : undefined);
  const draft: TicketDraft = { ...fields, readiness: judged.readiness, reason: judged.reason, gaps: read.gaps };
  return {
    change: { state: "ready", draft },
    note: `draft ${record.id} is ready: ${judged.readiness}`,
    answer: json(200, { ok: true }),
  };
}

/** The agent's text, cut to `max` characters, with credentials taken out. */
function clean(text: string, max: number): string {
  return head(redact(plainText(text)).trim(), max);
}

function cleanLine(text: string, max: number): string {
  return head(redact(oneLine(text)), max);
}

/** What a ready draft says, checked. It may name only the repositories it read. */
function readReport(
  body: unknown,
  allowed: readonly RepoKey[],
): { fields: Omit<DraftFields, "figmaUrl">; gaps: DraftGap[] } | string {
  if (!isRecord(body) || body.status !== "ready" || !isRecord(body.draft)) return "it is not a draft";
  const draft = body.draft;
  if (typeof draft.title !== "string" || typeof draft.description !== "string") {
    return "it has no title or no description";
  }
  // The tag in front is Autopilot's to give, from the repositories.
  const said = cleanLine(draft.title, DRAFT_LIMITS.title * 2);
  const title = cleanLine(mapTitleToRepo(said)?.rest || said, DRAFT_LIMITS.title);
  if (title === "") return "it has no title";
  const description = clean(draft.description, DRAFT_LIMITS.description);

  if (!Array.isArray(draft.repos)) return "it names no repositories";
  const repos: DraftRepo[] = [];
  for (const entry of draft.repos as unknown[]) {
    if (!isRecord(entry) || typeof entry.reason !== "string") return "a repository is not named";
    const repo = allowed.find((key) => key === entry.repo);
    if (repo === undefined) return "it names a repository it did not read";
    if (repos.some((known) => known.repo === repo)) continue;
    repos.push({ repo, reason: cleanLine(entry.reason, DRAFT_LIMITS.reason) });
  }

  const doneWhen = Array.isArray(draft.doneWhen)
    ? (draft.doneWhen as unknown[])
        .filter((item): item is string => typeof item === "string")
        .map((item) => cleanLine(item, DRAFT_LIMITS.item))
        .filter((item) => item !== "")
        .slice(0, DRAFT_LIMITS.doneWhen)
    : [];
  const gaps = Array.isArray(draft.gaps)
    ? (draft.gaps as unknown[])
        .flatMap((gap) =>
          isRecord(gap) && typeof gap.text === "string" && typeof gap.fix === "string"
            ? [{ text: cleanLine(gap.text, DRAFT_LIMITS.gap), fix: cleanLine(gap.fix, DRAFT_LIMITS.gap) }]
            : [],
        )
        .filter((gap) => gap.text !== "")
        .slice(0, DRAFT_LIMITS.gaps)
    : [];
  const order = allowed;
  repos.sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
  return { fields: { title, description, repos, doneWhen }, gaps };
}
