import { createSign } from "node:crypto";
import type { GitHubAccess } from "@autopilot/core";
import { userGrantOf, type UserGrant } from "./github-user";
import { HttpError, requestJson, requestText, type FetchLike } from "./http";

const API = "https://api.github.com";

const BASE_HEADERS = {
  accept: "application/vnd.github+json",
  "user-agent": "autopilot-control",
};

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/** A key pasted through a form sometimes arrives with literal "\n" in place of line breaks. */
export function normalisePem(pem: string): string {
  return pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
}

/** The short-lived token a GitHub App uses to speak as itself. Valid for nine minutes. */
export function appJwt(appId: string, privateKeyPem: string, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(normalisePem(privateKeyPem)).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

/**
 * "pulls" reads pull requests and nothing else: the web app's Home asks how each one stands.
 * "review" reads a pull request together with what it changes, as a diff.
 */
export type RepoAccess = "read" | "write" | "pulls" | "review" | "actions" | "rerun" | "checks" | "alerts" | "meta" | "gates";

const PERMISSIONS: Record<RepoAccess, Record<string, string>> = {
  // A run waits for its pull request's checks and reads a failed job's log to fix it.
  write: { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read" },
  read: { contents: "read" },
  pulls: { pull_requests: "read" },
  review: { contents: "read", pull_requests: "read" },
  // Workflow runs, jobs, logs and timing; re-running a job is the only write.
  actions: { actions: "read" },
  rerun: { actions: "write" },
  // The web app reads a pull request's check runs and commit statuses with this alone.
  checks: { checks: "read", statuses: "read" },
  // Security reads the repository's Dependabot alerts with this alone, where the App is given leave to.
  alerts: { vulnerability_alerts: "read" },
  // Add a skill reads public repositories with this alone, for GitHub's rate limit, not for access
  // (skill-source.ts): the narrowest token an App can be given. Used for nothing else.
  meta: { metadata: "read" },
  // What GitHub's merge rules need of a pull request (github-pulls.ts, gates): its reviews and its
  // checks in one question, which a token for either alone is refused part of. Reads only.
  gates: { pull_requests: "read", checks: "read", statuses: "read" },
};

/** The GitHub App itself: finds where it is installed and issues repository tokens. */
/** Whether `name` can be a branch's name as git allows it (git check-ref-format), for a URL's path. */
export function isBranchName(name: string): boolean {
  return name !== "" && name.length <= 250 && !name.includes("..") && !name.includes("@{") && !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name) && !name.startsWith("/") && !name.endsWith("/") && !name.endsWith(".");
}

export class GitHubApp {
  constructor(
    private readonly appId: string,
    private readonly privateKeyPem: string,
    private readonly fetchImpl?: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  private headers(): Record<string, string> {
    const jwt = appJwt(this.appId, this.privateKeyPem, Math.floor(this.now() / 1000));
    return { ...BASE_HEADERS, authorization: `Bearer ${jwt}` };
  }

  async describe(): Promise<{ id: number; slug: string; clientId: string }> {
    const app = await requestJson<{ id: number; slug: string; client_id?: string }>(
      "GitHub",
      `${API}/app`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl },
    );
    return { id: app.id, slug: app.slug, clientId: app.client_id ?? "" };
  }

  /** Null when the App is not installed on that repository. */
  async repoInstallationId(owner: string, repo: string): Promise<number | null> {
    try {
      const installation = await requestJson<{ id: number }>(
        "GitHub",
        `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
        { method: "GET", headers: this.headers() },
        { fetchImpl: this.fetchImpl },
      );
      return installation.id;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * A token for the repositories named and no other: one for a coding run, several for a
   * planning run, which reads them all and gets "read". "write" carries only what a coding
   * run needs: push a branch and open a pull request. GitHub expires a token after one hour.
   */
  async createRepoToken(
    installationId: number,
    repo: string | readonly string[],
    access: RepoAccess,
  ): Promise<GitHubAccess> {
    const repositories = typeof repo === "string" ? [repo] : [...repo];
    // GitHub reads an empty list as "every repository of the installation".
    if (repositories.length === 0) throw new Error("A token must name its repositories");
    const result = await requestJson<{ token: string; expires_at: string }>(
      "GitHub",
      `${API}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({
          repositories,
          permissions: PERMISSIONS[access],
        }),
      },
      { fetchImpl: this.fetchImpl },
    );
    return { token: result.token, expiresAt: result.expires_at };
  }

  /**
   * What the App may see of an organization: its installation there, whether the organization
   * granted it Members (read who is in it), and whether the App asks for that at all. Null when
   * the App is not installed on the organization. Two calls, with the App's own token.
   */
  async orgAccess(org: string): Promise<OrgAccess | null> {
    let installation: { id: number; permissions?: Record<string, string>; html_url?: string };
    try {
      installation = await requestJson(
        "GitHub",
        `${API}/orgs/${encodeURIComponent(org)}/installation`,
        { method: "GET", headers: this.headers() },
        { fetchImpl: this.fetchImpl },
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
    const app = await requestJson<{ slug: string; permissions?: Record<string, string>; owner?: { login?: string; type?: string } | null }>(
      "GitHub",
      `${API}/app`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl },
    );
    const owner = app.owner?.login ?? "";
    const permissionsUrl =
      app.owner?.type === "Organization"
        ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(app.slug)}/permissions`
        : `https://github.com/settings/apps/${encodeURIComponent(app.slug)}/permissions`;
    const reads = (grant: string | undefined) => grant === "read" || grant === "write";
    return {
      installationId: installation.id,
      members: reads(installation.permissions?.members),
      asksMembers: reads(app.permissions?.members),
      // An account permission: each person grants it as they sign in. GitHub has named it both ways.
      asksEmails: reads(app.permissions?.email_addresses) || reads(app.permissions?.emails),
      installationUrl:
        typeof installation.html_url === "string" && installation.html_url.startsWith("https://github.com/")
          ? installation.html_url
          : `https://github.com/organizations/${encodeURIComponent(org)}/settings/installations/${installation.id}`,
      permissionsUrl,
    };
  }

  /** A token that reads the organization's members and nothing else. */
  private async membersToken(installationId: number): Promise<string> {
    const result = await requestJson<{ token: string }>(
      "GitHub",
      `${API}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ permissions: { members: "read" } }),
      },
      { fetchImpl: this.fetchImpl },
    );
    return result.token;
  }

  /**
   * Everyone in the organization, each with whether they are an owner: its members list twice,
   * the owners and then everyone, every page up to ORG_PAGES. Needs the Members permission.
   */
  async orgMembers(installationId: number, org: string): Promise<OrgMember[]> {
    const token = await this.membersToken(installationId);
    const headers = { ...BASE_HEADERS, authorization: `Bearer ${token}` };
    const list = async (role: "admin" | "all") => {
      const found: OrgMember[] = [];
      for (let page = 1; page <= ORG_PAGES; page++) {
        const people = await requestJson<{ id?: unknown; login?: unknown; avatar_url?: unknown }[]>(
          "GitHub",
          `${API}/orgs/${encodeURIComponent(org)}/members?role=${role}&per_page=${ORG_PAGE}&page=${page}`,
          { method: "GET", headers },
          { fetchImpl: this.fetchImpl },
        );
        for (const one of people) {
          if (typeof one.id !== "number" || typeof one.login !== "string") continue;
          found.push({ id: one.id, login: one.login, avatarUrl: typeof one.avatar_url === "string" ? one.avatar_url : null, owner: role === "admin" });
        }
        if (people.length < ORG_PAGE) break;
      }
      return found;
    };
    const owners = await list("admin");
    const ownerIds = new Set(owners.map((one) => one.id));
    return [...owners, ...(await list("all")).filter((one) => !ownerIds.has(one.id))];
  }

  /**
   * The logins of one team's members, its child teams' too, as GitHub lists them: the first
   * ORG_PAGES pages. Needs the Members permission. Null when the organization has no such team.
   */
  async teamMembers(installationId: number, org: string, team: string): Promise<string[] | null> {
    const token = await this.membersToken(installationId);
    const headers = { ...BASE_HEADERS, authorization: `Bearer ${token}` };
    const found: string[] = [];
    for (let page = 1; page <= ORG_PAGES; page++) {
      let people: { login?: unknown }[];
      try {
        people = await requestJson<{ login?: unknown }[]>(
          "GitHub",
          `${API}/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(team)}/members?per_page=${ORG_PAGE}&page=${page}`,
          { method: "GET", headers },
          { fetchImpl: this.fetchImpl },
        );
      } catch (error) {
        if (error instanceof HttpError && error.status === 404 && page === 1) return null;
        throw error;
      }
      for (const one of people) if (typeof one.login === "string") found.push(one.login);
      if (people.length < ORG_PAGE) break;
    }
    return found;
  }

  /** One account's membership now: null when it is not an active member of the organization. */
  async membership(installationId: number, org: string, login: string): Promise<{ id: number; owner: boolean } | null> {
    const token = await this.membersToken(installationId);
    try {
      const answer = await requestJson<{ state?: unknown; role?: unknown; user?: { id?: unknown } | null }>(
        "GitHub",
        `${API}/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
        { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
        { fetchImpl: this.fetchImpl },
      );
      if (answer.state !== "active" || typeof answer.user?.id !== "number") return null;
      return { id: answer.user.id, owner: answer.role === "admin" };
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }
}

/** What the App may see of an organization (GitHubApp.orgAccess). */
export interface OrgAccess {
  installationId: number;
  /** The organization granted the App its Members permission: it can read who is in it. */
  members: boolean;
  /** The App asks for the Members permission at all. */
  asksMembers: boolean;
  /** The App asks for the Email addresses permission (an account permission): people's verified emails can be read. */
  asksEmails?: boolean;
  /** The installation's page in GitHub, where an owner accepts a permission the App asks for. */
  installationUrl: string;
  /** The App's own permissions page in GitHub, where its owner adds one. */
  permissionsUrl: string;
}

/** One member of an organization, as its members list gives them. */
export interface OrgMember {
  id: number;
  login: string;
  avatarUrl: string | null;
  /** An owner of the organization. */
  owner: boolean;
}

/** An organization's members are read this many to a page, to this many pages: 3,000 people. */
const ORG_PAGE = 100;
const ORG_PAGES = 30;

export interface PullRequestRef {
  url: string;
  number: number;
}

/** One repository, reached with a repository token. */
/** GitHub's largest page. */
const PAGE = 100;

/** One pull request in a list, as GitHub sends it. Only what is read here. */
interface ListedPull {
  number?: unknown;
  title?: unknown;
  html_url?: unknown;
  merged_at?: unknown;
  updated_at?: unknown;
  user?: { login?: unknown } | null;
  head?: { ref?: unknown } | null;
  draft?: unknown;
  created_at?: unknown;
}
/** How many pages a list is read to, at most: 1,000 entries. */
const LIST_PAGES = 10;

export class GitHubRepo {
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

  async info(): Promise<{ defaultBranch: string; cloneUrl: string }> {
    const repo = await requestJson<{ default_branch: string; clone_url: string }>(
      "GitHub",
      this.base,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl },
    );
    return { defaultBranch: repo.default_branch, cloneUrl: repo.clone_url };
  }

  async branchExists(branch: string): Promise<boolean> {
    try {
      await requestJson<unknown>(
        "GitHub",
        `${this.base}/branches/${branch.split("/").map(encodeURIComponent).join("/")}`,
        { method: "GET", headers: this.headers() },
        { fetchImpl: this.fetchImpl },
      );
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
  }

  async openPull(input: {
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestRef> {
    const pull = await requestJson<{ html_url: string; number: number }>(
      "GitHub",
      `${this.base}/pulls`,
      {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ ...input, maintainer_can_modify: false }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs: 20_000 },
    );
    return { url: pull.html_url, number: pull.number };
  }

  /**
   * The open pull request whose branch is `head`, or null when there is none.
   *
   * GitHub drops a filter it cannot read and then lists every open pull request. So the
   * answer is not taken on trust: only an entry that names this very branch counts.
   */
  async findPull(head: string): Promise<PullRequestRef | null> {
    const query = new URLSearchParams({
      head: `${this.owner}:${head}`,
      state: "open",
      per_page: "20",
    });
    const pulls = await requestJson<
      {
        html_url: string;
        number: number;
        head?: { ref?: string; repo?: { full_name?: string } | null } | null;
      }[]
    >(
      "GitHub",
      `${this.base}/pulls?${query.toString()}`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl },
    );
    // A fork can have a branch of the same name. The branch must be this repository's own.
    const here = `${this.owner}/${this.name}`.toLowerCase();
    const found = Array.isArray(pulls)
      ? pulls.find(
          (pull) =>
            pull?.head?.ref === head && pull.head.repo?.full_name?.toLowerCase() === here,
        )
      : undefined;
    return found ? { url: found.html_url, number: found.number } : null;
  }

  /**
   * Every pull request whose changes are on this repository's own branch, open or not, newest
   * first: what became of the work on a branch. A fork's branch of the same name is not this one.
   */
  async pullsOnBranch(head: string): Promise<PullState[]> {
    const query = new URLSearchParams({ head: `${this.owner}:${head}`, state: "all", per_page: "20" });
    const pulls = await requestJson<RawPull[]>(
      "GitHub",
      `${this.base}/pulls?${query.toString()}`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl },
    );
    const here = `${this.owner}/${this.name}`.toLowerCase();
    return (Array.isArray(pulls) ? pulls : [])
      .filter((pull) => pull?.head?.ref === head && pull.head.repo?.full_name?.toLowerCase() === here)
      .map((pull) => pullStateOf(pull));
  }

  /**
   * What a pull request changes, as a diff. Null when the repository has none with that
   * number. GitHub refuses a very large diff (status 406): that fails like any refusal.
   *
   * The token must read the repository's contents as well as its pull requests ("review", or
   * "write"). A diff is the code: in a private repository GitHub refuses it to a token that
   * reads pull requests alone (403, "Resource not accessible by integration"), though that
   * token reads the pull request itself.
   */
  async pullDiff(number: number): Promise<string | null> {
    try {
      return await requestText(
        "GitHub",
        `${this.base}/pulls/${number}`,
        { method: "GET", headers: { ...this.headers(), accept: "application/vnd.github.diff" } },
        { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * What one commit changes against a branch, as a diff: GitHub's comparison of `base` with the
   * commit `head` by its id, three dots, as a pull request's diff is made (from where the two
   * meet). It is that commit's, whatever is pushed meanwhile. Null when GitHub has no such
   * branch or commit. GitHub refuses a very large diff: that fails like any refusal. The token
   * must read the repository's contents, as for pullDiff.
   */
  async commitDiff(base: string, head: string): Promise<string | null> {
    if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("not a commit");
    if (!isBranchName(base)) throw new Error("not a branch");
    const ref = base.split("/").map(encodeURIComponent).join("/");
    try {
      return await requestText(
        "GitHub",
        `${this.base}/compare/${ref}...${head}`,
        { method: "GET", headers: { ...this.headers(), accept: "application/vnd.github.diff" } },
        { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * How many pull requests are open. Read 100 to a page, up to `maxPages` pages: `more` is
   * true when the last page was full, and the count is then a lower bound. See `scan` for a
   * list that changes while it is read.
   */
  async openPulls(maxPages = LIST_PAGES): Promise<{ count: number; more: boolean; drafts: number; oldestAt: string | null }> {
    // What each one is, from the same pages: whether it is a draft, and when it was opened.
    const facts = new Map<number, { draft: boolean; created: number }>();
    const { seen, more } = await this.scan({ state: "open" }, maxPages, (page) => {
      for (const pull of page) {
        if (typeof pull?.number !== "number") continue;
        const created = typeof pull.created_at === "string" ? Date.parse(pull.created_at) : NaN;
        facts.set(pull.number, { draft: pull.draft === true, created });
      }
      return false;
    });
    let drafts = 0;
    let oldest = Number.POSITIVE_INFINITY;
    for (const number of seen) {
      const one = facts.get(number);
      if (!one) continue;
      if (one.draft) drafts += 1;
      if (Number.isFinite(one.created) && one.created < oldest) oldest = one.created;
    }
    return { count: seen.size, more, drafts, oldestAt: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null };
  }

  /**
   * The pull requests merged since `since`, newest first. All pull requests, open and closed,
   * are read by when they last changed, 100 to a page, until a page reaches back past
   * `since`: one that was merged since then has changed since then too. Closed ones alone
   * would not do: one that is reopened while the pages are read leaves that list, and the
   * next one moves up unseen. Up to `maxPages` pages: `more` is true when they ran out
   * before that point, or when the list would not hold still.
   */
  async mergedPulls(
    since: number,
    maxPages = LIST_PAGES,
  ): Promise<{ pulls: MergedPull[]; more: boolean }> {
    // A pull request merged stays merged: what a first reading found counts after a restart.
    const merged = new Map<number, MergedPull>();
    const { more } = await this.scan(
      { state: "all", sort: "updated", direction: "desc" },
      maxPages,
      (page) => {
        for (const pull of page) {
          const at = typeof pull.merged_at === "string" ? Date.parse(pull.merged_at) : NaN;
          if (!(at >= since) || typeof pull.number !== "number" || typeof pull.html_url !== "string") {
            continue;
          }
          merged.set(pull.number, {
            number: pull.number,
            title: typeof pull.title === "string" ? pull.title : "",
            url: pull.html_url,
            mergedAt: new Date(at).toISOString(),
            author: typeof pull.user?.login === "string" ? pull.user.login : null,
            branch: typeof pull.head?.ref === "string" ? pull.head.ref : "",
          });
        }
        const last = page[page.length - 1];
        const changed = typeof last?.updated_at === "string" ? Date.parse(last.updated_at) : NaN;
        return !(changed >= since);
      },
    );
    return {
      pulls: [...merged.values()].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)),
      more,
    };
  }

  /**
   * Reads a list of pull requests 100 to a page, until a short page, until `enough` says the
   * page reaches far enough, or up to `maxPages` pages. GitHub's pages are counted from the
   * top of a list that can change while it is read: a pull request that moves up pushes the
   * one before it onto the next page, where it shows twice, and can itself be missed. So a
   * pull request seen twice starts the reading over, once. If the list moves again, `more`
   * says the answer may be short. That holds for a list nothing leaves while it is read;
   * for the open ones, one that closes is counted once all the same.
   */
  private async scan(
    filter: Record<string, string>,
    maxPages: number,
    enough: (page: ListedPull[]) => boolean,
  ): Promise<{ seen: Set<number>; more: boolean }> {
    for (let attempt = 1; ; attempt += 1) {
      const seen = new Set<number>();
      let moved = false;
      let complete = false;
      for (let page = 1; page <= maxPages && !complete; page += 1) {
        const query = new URLSearchParams({ ...filter, per_page: String(PAGE), page: String(page) });
        const answer = await requestJson<ListedPull[]>(
          "GitHub",
          `${this.base}/pulls?${query.toString()}`,
          { method: "GET", headers: this.headers() },
          { fetchImpl: this.fetchImpl },
        );
        const list = Array.isArray(answer) ? answer : [];
        for (const pull of list) {
          if (typeof pull?.number !== "number") continue;
          if (seen.has(pull.number)) moved = true;
          seen.add(pull.number);
        }
        complete = enough(list) || list.length < PAGE;
        // The pages after this one are no better.
        if (moved) break;
      }
      if (moved && attempt < 2) continue;
      return { seen, more: moved || !complete };
    }
  }

  /**
   * Every file path on a branch. `truncated` is true when GitHub left some out: it stops at
   * 100,000 entries.
   */
  async tree(ref: string): Promise<{ paths: string[]; truncated: boolean }> {
    const answer = await requestJson<{
      tree?: { path?: unknown; type?: unknown }[];
      truncated?: unknown;
    }>(
      "GitHub",
      `${this.base}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      { method: "GET", headers: this.headers() },
      { fetchImpl: this.fetchImpl, timeoutMs: 20_000 },
    );
    return {
      paths: (answer.tree ?? [])
        .filter((entry) => entry.type === "blob" && typeof entry.path === "string")
        .map((entry) => entry.path as string),
      truncated: answer.truncated === true,
    };
  }

  /** A file's text on a branch, or null when there is no such file. */
  async fileText(path: string, ref: string): Promise<string | null> {
    try {
      return await requestText(
        "GitHub",
        `${this.base}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`,
        { method: "GET", headers: { ...this.headers(), accept: "application/vnd.github.raw+json" } },
        { fetchImpl: this.fetchImpl, timeoutMs: 15_000 },
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** How a pull request stands, or null when the repository has none with that number. */
  async pull(number: number): Promise<PullState | null> {
    try {
      const pull = await requestJson<RawPull>(
        "GitHub",
        `${this.base}/pulls/${number}`,
        { method: "GET", headers: this.headers() },
        { fetchImpl: this.fetchImpl },
      );
      return pullStateOf(pull);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }
}

/** A pull request as GitHub's REST API gives it: the fields read here. */
interface RawPull {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  merged_by?: { login?: string } | null;
  closed_at?: string | null;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  user?: { login?: string } | null;
  created_at?: string | null;
}

function pullStateOf(pull: RawPull): PullState {
  // The list of a branch's pull requests leaves out who merged one, and whether it was: a
  // merged one has its time.
  const merged = pull.merged === true || (typeof pull.merged_at === "string" && pull.merged_at !== "");
  return {
    number: pull.number,
    url: pull.html_url,
    state: merged ? "merged" : pull.state === "open" ? "open" : "closed",
    endedAt: (merged ? pull.merged_at : pull.closed_at) ?? null,
    mergedBy: merged ? (pull.merged_by?.login ?? null) : null,
    ...(pull.head?.ref
      ? {
          head: {
            ref: pull.head.ref,
            repo: pull.head.repo?.full_name ?? null,
            ...(typeof pull.head.sha === "string" && /^[0-9a-f]{40}$/.test(pull.head.sha) ? { sha: pull.head.sha } : {}),
          },
        }
      : {}),
    ...(pull.user?.login ? { author: pull.user.login } : {}),
    ...(typeof pull.created_at === "string" && !Number.isNaN(Date.parse(pull.created_at)) ? { openedAt: pull.created_at } : {}),
  };
}

export interface PullState {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  /** When it was merged or closed, ISO 8601. Null while it is open. */
  endedAt: string | null;
  /** The account that merged it. */
  mergedBy: string | null;
  /** Its branch, and the repository that branch is in (owner/name): a fork's is not this one. */
  head?: { ref: string; repo: string | null; sha?: string };
  /** The account that opened it. Autopilot's own is the App's bot. */
  author?: string;
  /** When it was opened, ISO 8601. */
  openedAt?: string;
}

/** A pull request that was merged, as the list of a repository's pull requests gives it. */
export interface MergedPull {
  number: number;
  title: string;
  url: string;
  /** ISO 8601 */
  mergedAt: string;
  /** Who opened it. The list does not say who merged it. */
  author: string | null;
  /** The branch it came from. */
  branch: string;
}

/** A person, as GitHub names them. */
export interface GitHubPerson {
  /** GitHub's number for the account. It stays the same when the account is renamed. */
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** The email on their public profile. Null: none. Used, with the others, to match their Linear account. */
  publicEmail?: string | null;
  /**
   * Their verified emails, when the App may read them (its Email addresses permission). Null when
   * it may not, or GitHub did not give them.
   */
  verifiedEmails?: string[] | null;
  /**
   * The person's permission GitHub gave at sign-in (github-user.ts). Only the sign-in reads it,
   * to keep it in the person's own secret once they are let in: it never goes into the hand-off,
   * the session, an address or an answer. Left out, or null: none.
   */
  grant?: UserGrant | null;
}

/**
 * Who is signing in to the web app. GitHub sent the browser back with a code; this trades
 * the code for a token of that person's and asks GitHub who they are. The token, with its
 * refresh token and when each ends, is handed back to the sign-in alone (`grant`), which keeps
 * it for a person it lets in; nothing here stores or logs it.
 *
 * Null when GitHub does not accept the code (used twice, too old, or made up): the person
 * starts again. Any other refusal is a fault in the setup, such as a wrong client secret,
 * and fails with GitHub's word for it so that it can be seen and put right.
 */
export async function identifyPerson(
  input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): Promise<GitHubPerson | null> {
  // The secret goes in the body, never in the address.
  const answer = await quietly(() =>
    requestJson<{ access_token?: unknown; error?: unknown }>(
      "GitHub",
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": BASE_HEADERS["user-agent"],
        },
        body: new URLSearchParams({
          client_id: input.clientId,
          client_secret: input.clientSecret,
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier,
        }).toString(),
      },
      { fetchImpl },
    ),
  );
  // GitHub answers 200 with an "error" field when it refuses.
  if (typeof answer?.access_token !== "string" || answer.access_token === "") {
    const word = typeof answer?.error === "string" ? answer.error.replace(/[^a-z_]/g, "") : "";
    if (word === "bad_verification_code") return null;
    throw new Error(`GitHub refused the sign-in: ${word.slice(0, 60) || "no token in its answer"}`);
  }

  const token = answer.access_token;
  const grant = userGrantOf(answer, now());
  const user = await quietly(() =>
    requestJson<{ id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown; email?: unknown }>(
      "GitHub",
      `${API}/user`,
      { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
      { fetchImpl },
    ),
  );
  if (typeof user?.id !== "number" || typeof user.login !== "string") {
    throw new Error("GitHub did not say who signed in");
  }
  return {
    id: user.id,
    login: user.login,
    name: typeof user.name === "string" && user.name !== "" ? user.name : null,
    avatarUrl: typeof user.avatar_url === "string" ? user.avatar_url : null,
    publicEmail: typeof user.email === "string" && user.email.includes("@") ? user.email : null,
    verifiedEmails: await verifiedEmails(token, fetchImpl),
    grant,
  };
}

/** The most verified emails of one person that are kept for matching. */
const EMAILS_KEPT = 10;

/**
 * The person's verified emails, the primary first, with their own token. Null when the App may
 * not read them (it lacks the Email addresses permission) or GitHub does not answer: an email
 * only helps, and a sign-in never fails for want of one.
 */
async function verifiedEmails(token: string, fetchImpl?: FetchLike): Promise<string[] | null> {
  try {
    const emails = await requestJson<{ email?: unknown; primary?: unknown; verified?: unknown }[]>(
      "GitHub",
      `${API}/user/emails`,
      { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
      { fetchImpl },
    );
    if (!Array.isArray(emails)) return null;
    const verified = emails
      .filter((one) => one.verified === true && typeof one.email === "string" && one.email.includes("@"))
      .sort((a, b) => Number(b.primary === true) - Number(a.primary === true))
      .map((one) => one.email as string);
    return verified.slice(0, EMAILS_KEPT);
  } catch {
    return null;
  }
}

/**
 * These two calls carry the client secret, the sign-in code and the person's token. A
 * refusal is passed on with its status and nothing of what GitHub wrote back, in case an
 * answer ever repeats what it was sent.
 */
async function quietly<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof HttpError) {
      throw new HttpError(error.service, error.status, "its answer is not repeated here");
    }
    throw error;
  }
}

/**
 * GitHub's number for the account that has a login now: public, so any token reads it. Null
 * when no account has that login. An alert waits on it, so it waits 4 seconds at most.
 */
export async function accountIdOf(login: string, token: string, fetchImpl?: FetchLike): Promise<number | null> {
  try {
    const user = await requestJson<{ id?: unknown }>(
      "GitHub",
      `${API}/users/${encodeURIComponent(login)}`,
      { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
      { fetchImpl, timeoutMs: 4_000 },
    );
    if (typeof user?.id !== "number" || !Number.isInteger(user.id)) throw new Error("GitHub did not say the account's number");
    return user.id;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** The commit identity GitHub shows as the App's bot account. */
export async function botIdentity(
  slug: string,
  token: string,
  fetchImpl?: FetchLike,
): Promise<{ name: string; email: string }> {
  const login = `${slug}[bot]`;
  const user = await requestJson<{ id: number }>(
    "GitHub",
    `${API}/users/${encodeURIComponent(login)}`,
    { method: "GET", headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` } },
    { fetchImpl },
  );
  return { name: login, email: `${user.id}+${login}@users.noreply.github.com` };
}

/** What GitHub gives for a GitHub App made from a manifest: everything Autopilot runs on as that App. */
export interface ConvertedApp {
  id: number;
  slug: string;
  name: string;
  /** The account the App belongs to, and whether it is an organization. */
  owner: { login: string; organization: boolean };
  clientId: string;
  clientSecret: string;
  /** Null when the App was made with its webhook off and GitHub made no secret for it. */
  webhookSecret: string | null;
  pem: string;
}

/**
 * The last step of GitHub's App Manifest flow: the code GitHub sent the browser back with, traded
 * for the App it made. The code is good once, for an hour. Null when GitHub does not know it (used,
 * too old, or made up). The answer holds the App's private key and secrets: nothing here logs it,
 * and an error carries only GitHub's status and its words, never what GitHub gave.
 */
export async function convertAppManifest(code: string, fetchImpl?: FetchLike): Promise<ConvertedApp | null> {
  let made: Record<string, unknown>;
  try {
    made = await requestJson<Record<string, unknown>>(
      "GitHub",
      `${API}/app-manifests/${encodeURIComponent(code)}/conversions`,
      { method: "POST", headers: BASE_HEADERS },
      { fetchImpl, timeoutMs: 15_000 },
    );
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 422)) return null;
    throw error;
  }
  const owner = typeof made?.owner === "object" && made.owner !== null ? (made.owner as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const app: ConvertedApp = {
    id: typeof made?.id === "number" && Number.isSafeInteger(made.id) && made.id > 0 ? made.id : 0,
    slug: text(made?.slug),
    name: text(made?.name),
    owner: { login: text(owner.login), organization: owner.type === "Organization" },
    clientId: text(made?.client_id),
    clientSecret: text(made?.client_secret),
    webhookSecret: typeof made?.webhook_secret === "string" && made.webhook_secret !== "" ? made.webhook_secret : null,
    pem: text(made?.pem),
  };
  const missing = (["slug", "clientId", "clientSecret", "pem"] as const).filter((key) => app[key] === "");
  if (app.id === 0) missing.unshift("id" as never);
  if (app.owner.login === "") missing.push("owner" as never);
  // Names only: what GitHub gave is never put in an error.
  if (missing.length > 0) throw new Error(`GitHub's answer for the new App lacks: ${missing.join(", ")}`);
  return app;
}
