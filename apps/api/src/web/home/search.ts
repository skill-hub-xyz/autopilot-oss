import {
  repositories,
  SEARCH_MAX,
  SEARCH_MIN,
  mapTitleToRepo,
  type SearchHit,
  type SearchResults,
} from "@autopilot/core";
import type { CommitEntry } from "@autopilot/connectors/github-pulls";
import { readGitHub, ticketOf } from "../../github-mirror";
import { loadHome } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { openPullsOf, readerOf } from "../development/facts";

/**
 * Home's search: tickets, pull requests and commits, by key, number, sha or words in a title.
 * It looks through what Home has read already, Autopilot's tickets and the team's open ones,
 * and the pull requests open or merged in 30 days. Linear is asked only for a ticket key that
 * none of those holds, and GitHub only for what looks like a sha: once for each repository
 * and sha in a few minutes, and for a few new shas a minute for each person. The page asks for
 * a sha only after a longer pause, or on Enter.
 */

const TICKETS = 8;

/**
 * Where a ticket that is not with Autopilot opens: its own page in Autopilot, which shows its
 * runs, or the Send sheet when it has had none. A ticket opens in Linear only from that page.
 */
const ticketPath = (key: string) => `/run/${key}`;
const PULLS = 8;
/** How old a Home answer search may look through: a person types several searches a minute. */
const HOME_MAX_AGE_MS = 60_000;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How long what GitHub said of a sha in a repository is reused, a failure included. */
export const SHA_TTL_MS = 3 * 60_000;

/** How many answers about shas are kept: past that, the oldest is let go. */
export const SHA_KEPT = 500;
/** How many new shas one person may have GitHub asked about in a minute. */
export const SHA_LOOKUPS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

interface ShaMemory {
  /** What GitHub said of a sha in a repository, by "owner/name@sha". */
  found: Map<string, { at: number; found: Promise<CommitEntry | null> }>;
  /** When each person's latest new shas were looked up, by login. */
  lookups: Map<string, number[]>;
}

const shaMemories = new WeakMap<Deps, ShaMemory>();

function shaMemoryOf(deps: Deps): ShaMemory {
  let memory = shaMemories.get(deps);
  if (!memory) shaMemories.set(deps, (memory = { found: new Map(), lookups: new Map() }));
  return memory;
}

/** Keeps a value under a key as the newest, and lets the oldest go past `max`. */
export function keepNewest<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= max) break;
    map.delete(oldest);
  }
}

const shaKey = (target: { owner: string; name: string }, sha: string) => `${target.owner}/${target.name}@${sha}`.toLowerCase();

/** Whether what GitHub said of a sha in a repository is kept and young enough to reuse. */
function knownSha(deps: Deps, target: { owner: string; name: string }, sha: string): boolean {
  const held = shaMemoryOf(deps).found.get(shaKey(target, sha));
  return held !== undefined && deps.now() - held.at < SHA_TTL_MS;
}

/** Whether a person may have one more new sha looked up now. When they may, it is counted. */
function mayLookUp(deps: Deps, login: string): boolean {
  const { lookups } = shaMemoryOf(deps);
  const who = login.toLowerCase();
  const recent = (lookups.get(who) ?? []).filter((at) => deps.now() - at < MINUTE_MS);
  const allowed = recent.length < SHA_LOOKUPS_PER_MINUTE;
  if (allowed) recent.push(deps.now());
  keepNewest(lookups, who, recent, 100);
  return allowed;
}

/**
 * A commit by the start of its sha in one repository. Each question is asked once for a few
 * minutes, however many searches ask it at once or again: a failure counts as nothing found.
 */
function commitBySha(deps: Deps, target: { owner: string; name: string }, sha: string): Promise<CommitEntry | null> {
  const { found } = shaMemoryOf(deps);
  const key = shaKey(target, sha);
  const held = found.get(key);
  if (held && deps.now() - held.at < SHA_TTL_MS) return held.found;
  const answer = Promise.resolve()
    .then(() => readerOf(deps, target.owner, target.name).commit(sha))
    .catch(() => null);
  keepNewest(found, key, { at: deps.now(), found: answer }, SHA_KEPT);
  return answer;
}

export async function search(query: URLSearchParams, login: string, deps: Deps): Promise<HttpResponse> {
  const q = (query.get("q") ?? "").replace(/\s+/g, " ").trim();
  if (q.length < SEARCH_MIN || q.length > SEARCH_MAX) return json(400, { error: "say what to look for" });
  const lower = q.toLowerCase();
  const team = deps.env.teamKey;
  const key = new RegExp(`^${escaped(team)}-[1-9]\\d{0,6}$`, "i").test(q) ? q.toUpperCase() : null;
  const number = /^#?([1-9]\d{0,8})$/.exec(q)?.[1];
  const sha = /^[0-9a-f]{7,40}$/i.test(q) ? q.toLowerCase() : null;
  // A sha GitHub has not been asked about lately counts against the person's few a minute.
  if (sha && repositories().some((target) => !knownSha(deps, target, sha)) && !mayLookUp(deps, login)) {
    return json(429, { error: "try again shortly" });
  }
  const has = (...texts: string[]) => texts.some((text) => text.toLowerCase().includes(lower));

  const home = await loadHome(deps, HOME_MAX_AGE_MS);
  const labelled = new Set(home.tickets.map((ticket) => ticket.key));

  const tickets: SearchHit[] = [
    ...home.tickets
      .filter((ticket) => ticket.key === key || has(ticket.key, ticket.title))
      .map((ticket) => ({
        kind: "ticket" as const,
        title: ticket.title,
        label: ticket.key,
        repo: ticket.repo,
        path: `/features/${ticket.key}`,
        url: ticket.url,
      })),
    ...(home.backlog ?? [])
      .filter((row) => row.key === key || has(row.key, row.title))
      .map((row) => ({
        kind: "ticket" as const,
        title: row.title,
        label: row.key,
        repo: row.repo,
        path: ticketPath(row.key),
        url: row.url,
      })),
  ];
  // A key neither list holds: a closed ticket, or one older than the lists.
  if (key && !tickets.some((hit) => hit.label === key)) {
    const issue = await (await deps.linear()).getIssue(key).catch(() => null);
    if (issue && issue.teamKey === team && /^https:\/\/linear\.app\//.test(issue.url)) {
      const mapped = mapTitleToRepo(issue.title);
      tickets.push({
        kind: "ticket",
        title: mapped?.rest || issue.title,
        label: issue.identifier,
        repo: mapped?.target.key ?? null,
        path: labelled.has(issue.identifier) ? `/features/${issue.identifier}` : ticketPath(issue.identifier),
        url: issue.url,
      });
    }
  }

  const featureOf = (branch: string, title: string) => {
    const found = ticketOf({ branch, title }, team);
    return found && labelled.has(found) ? `/features/${found}` : null;
  };
  const [open, mirror] = await Promise.all([
    Promise.all(
      repositories().map(async (target) => {
        const list = await openPullsOf(deps, target).catch(() => null);
        return (list?.value.pulls ?? []).map((pull) => ({ target, pull }));
      }),
    ),
    readGitHub(deps).catch(() => null),
  ]);
  const pulls: SearchHit[] = [];
  const seen = new Set<string>();
  const add = (hit: SearchHit) => {
    if (seen.has(hit.url)) return;
    seen.add(hit.url);
    pulls.push(hit);
  };
  for (const { target, pull } of open.flat()) {
    if (String(pull.number) === number || has(pull.title)) {
      add({
        kind: "pull",
        title: pull.title,
        label: `#${pull.number}`,
        repo: target.key,
        path: featureOf(pull.branch, pull.title),
        url: pull.url,
      });
    }
  }
  for (const { repo, pull } of mirror?.merged ?? []) {
    if (String(pull.number) === number || has(pull.title)) {
      add({
        kind: "pull",
        title: pull.title,
        label: `#${pull.number}`,
        repo,
        path: featureOf(pull.branch, pull.title),
        url: pull.url,
      });
    }
  }

  const commits: SearchHit[] = [];
  if (sha) {
    const found = await Promise.all(
      repositories().map(async (target) => {
        const commit = await commitBySha(deps, target, sha);
        return commit ? { target, commit } : null;
      }),
    );
    for (const entry of found) {
      if (!entry) continue;
      commits.push({
        kind: "commit",
        title: entry.commit.title,
        label: entry.commit.sha.slice(0, 7),
        repo: entry.target.key,
        path: null,
        url: entry.commit.url,
      });
    }
  }

  const results: SearchResults = {
    hits: [...tickets.slice(0, TICKETS), ...pulls.slice(0, PULLS), ...commits],
  };
  return json(200, results);
}
