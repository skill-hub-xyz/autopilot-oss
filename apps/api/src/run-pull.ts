import { isRecord, type CodeClaims, type RepoTarget } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import { GitHubUserError } from "@autopilot/connectors/github-user";
import type { PullState } from "@autopilot/connectors/github";
import { safeReason } from "./errors";
import { json, type HttpRequest, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { runPersonOf } from "./run-record";
import { keepOwnPull, ownPullOf, type AppWhy, type OwnPull, type OwnPullAs } from "./web/development/own-pulls";
import { actAsPerson, canKeepOf, whyNot } from "./web/team/github-token";
import { readPeople } from "./web/team/people";

/**
 * POST /runs/pull: a coding run's pull request, opened by the control function in the name of the
 * run's person (docs/how-it-works.md, "Acting as each person on GitHub").
 *
 * The worker pushes its branch with the App's token, as it always did, then asks here, with its
 * run token, to open the pull request: its branch (the one its token names, and no other), the
 * base, the title and the body. The pull request is opened as the person whose run it is (its
 * record says who, else the person whose own Claude token it uses), with the GitHub permission
 * Autopilot keeps for them: GitHub then names them as its author, and does not let them approve
 * it themselves. With no person, or when Autopilot cannot act as them for any reason (not
 * connected, signed out, not let in, GitHub refused or failed), it is opened by the App's own
 * account as before, and the record says why.
 *
 * Either way a record of it is written once (own-pulls.ts): that is what makes it Autopilot's
 * own from then on, never its author or its branch's name. Asked again (an answer lost on the
 * way), the open pull request on the branch is given back, and recorded if it was not.
 *
 * No person's token goes to the worker or into the answer: only the pull request's number and
 * address, and whose name it carries.
 */

/** What the worker is told. */
export interface RunPullAnswer {
  number: number;
  url: string;
  /** In whose name it was opened. */
  as: "person" | "app";
}

const WHERE = "POST /runs/pull";
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const TITLE_MAX = 256;
/** GitHub's own limit on a pull request's body. */
const BODY_MAX = 65_536;

interface Asked {
  title: string;
  base: string;
  body: string;
}

function readAsked(body: unknown, claims: CodeClaims): Asked | string {
  if (!isRecord(body)) return "the body must be an object";
  const { title, head, base, body: text } = body;
  if (head !== claims.branch) return "a run opens a pull request only from its own branch";
  if (typeof base !== "string" || !BRANCH.test(base) || base.includes("..") || base === claims.branch) return "name the branch it merges into";
  if (typeof title !== "string" || title.trim() === "" || title.length > TITLE_MAX) return `give a title of 1 to ${TITLE_MAX} characters`;
  if (typeof text !== "string" || text.length > BODY_MAX) return `give a body of at most ${BODY_MAX} characters`;
  return { title, base, body: text };
}

/** The run's person: by its record, else by the own Claude token its signed token names. Null: no one. */
async function personOf(deps: Deps, claims: CodeClaims): Promise<{ id: number; login: string } | null> {
  const kept = await runPersonOf(deps, claims.runId);
  const id = kept?.id ?? claims.person ?? null;
  if (id === null) return null;
  const login = kept?.login ?? (await readPeople(deps)).people[String(id)]?.login ?? null;
  return login === null ? null : { id, login };
}

export async function openRunPull(claims: CodeClaims, target: RepoTarget, request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    return json(400, { error: "the body is not JSON" });
  }
  const asked = readAsked(parsed, claims);
  if (typeof asked === "string") return json(400, { error: asked });
  const head = claims.branch;
  const name = `${target.owner}/${target.name}`;

  const app = await deps.githubApp();
  const installationId = await app.repoInstallationId(target.owner, target.name);
  if (installationId === null) return json(409, { error: "the GitHub App is not installed" });
  const { slug } = await app.describe();
  const bot = `${slug}[bot]`.toLowerCase();
  // The App's token is made here and stays here: it lists the branch's pull requests, and opens one when no person can.
  const access = await app.createRepoToken(installationId, target.name, "write");
  const repo = deps.repo(access.token, target.owner, target.name);
  const person = await personOf(deps, claims).catch((error: unknown) => {
    deps.recent.note(WHERE, `whose run ${claims.runId} is could not be read: ${safeReason(error)}`);
    return null;
  });

  const record = (number: number, as: OwnPullAs): OwnPull => ({
    v: 1,
    repo: name,
    number,
    ticket: claims.issueKey,
    run: claims.runId,
    as,
    at: deps.now(),
  });
  const reply = (pull: { number: number; url: string }, as: OwnPullAs): HttpResponse => {
    const said: RunPullAnswer = { number: pull.number, url: pull.url, as: "person" in as ? "person" : "app" };
    deps.recent.note(WHERE, `run ${claims.runId}'s pull request ${target.name}#${pull.number} is in ${"person" in as ? "its person's name" : `the App's name (${as.why})`}`);
    return json(200, said);
  };
  /** Writes its record, once (the first stays), then answers. Without a bucket nothing is kept. */
  const keepAndReply = async (pull: { number: number; url: string }, as: OwnPullAs): Promise<HttpResponse> =>
    reply(pull, deps.ui.development.writes ? (await keepOwnPull(deps, record(pull.number, as))).as : as);

  /** The open pull request on the run's branch, when there is one: given back if it is the run's own. Null: none. */
  const already = async (): Promise<HttpResponse | null> => {
    const open = (await repo.pullsOnBranch(head)).find(
      (pull: PullState) => pull.state === "open" && pull.head?.ref === head && pull.head.repo?.toLowerCase() === name.toLowerCase(),
    );
    if (!open) return null;
    const kept = await ownPullOf(deps, target.owner, target.name, open.number, true);
    if (kept) return reply(open, kept.as);
    // The App's own counts by its author: it was opened in its name, by an older worker or here.
    if (open.author?.toLowerCase() === bot) return reply(open, { app: true, why: person === null ? "no person" : "github_failed" });
    // Opened in the person's name a moment ago, and its record not written: it is theirs, on the run's own branch.
    if (person !== null && open.author?.toLowerCase() === person.login.toLowerCase()) return keepAndReply(open, { person: person.id, login: person.login });
    return json(409, { error: "a pull request Autopilot did not open is open on this branch" });
  };

  const found = await already();
  if (found) return found;

  // Only where its record can be kept: a pull request in a person's name is Autopilot's own by it alone.
  let why: AppWhy = "no person";
  if (person !== null && !deps.ui.development.writes) why = "not_connected";
  else if (person !== null) {
    if ((await canKeepOf(deps, person.id)) !== "yes") why = "not_connected";
    else {
      const act = await actAsPerson(deps, person, target);
      if (!act.ok) why = act.why;
      else {
        try {
          const opened = await act.github.openPull({ title: asked.title, head, base: asked.base, body: asked.body });
          return await keepAndReply(opened, { person: person.id, login: person.login });
        } catch (error) {
          // It may have been opened all the same, its answer lost: then it is given back as it is.
          deps.recent.note(WHERE, `run ${claims.runId}'s pull request was not opened as its person: ${safeReason(error)}`);
          const there = await already();
          if (there) return there;
          why = (error instanceof GitHubUserError ? whyNot(error) : null) ?? "github_failed";
        }
      }
    }
  }

  try {
    const opened = await repo.openPull({ title: asked.title, head, base: asked.base, body: asked.body });
    return await keepAndReply(opened, { app: true, why });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 422) throw error;
    // One opened meanwhile, or nothing to open: GitHub says which by what is there.
    const there = await already();
    if (there) return there;
    return json(422, { error: "GitHub did not open the pull request" });
  }
}
