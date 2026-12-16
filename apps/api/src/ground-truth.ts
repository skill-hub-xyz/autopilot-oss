import { repositories, type RepoTarget } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { readGitHub, ticketOf, type GitHubMirror } from "./github-mirror";
import type { PullAsk } from "./home";
import type { Deps } from "./ports";
import { openPullsOf, pullsIn, type OpenPullFacts } from "./web/development/facts";

/**
 * What GitHub says of a ticket's pull requests wins over Autopilot's own notes (home.ts reads
 * both). The notes name only the pull requests Autopilot opened. A person may open one for the
 * same ticket, or merge one outside Autopilot: GitHub has those under the ticket's key, in the
 * branch or the title, and this finds them.
 */

/** A pull request GitHub has under a ticket's key, and how it stands. */
export interface NamedPull {
  ask: PullAsk;
  pull: PullState;
}

/** One repository's open pull requests. Null when GitHub did not list them. */
export interface OpenList {
  target: RepoTarget;
  pulls: readonly Pick<OpenPullFacts, "number" | "url" | "branch" | "title">[] | null;
}

const keyOf = (ask: PullAsk) => `${ask.owner}/${ask.name}#${ask.number}`.toLowerCase();

/**
 * Every repository's open pull requests, as Development keeps them: half a minute, so GitHub
 * is asked nothing it was not asked lately. A list GitHub does not give is null, and fails
 * nothing.
 */
export async function openLists(deps: Deps): Promise<OpenList[]> {
  return await Promise.all(
    repositories().map(async (target) => ({
      target,
      pulls: await openPullsOf(deps, target).then(pullsIn, () => null),
    })),
  );
}

/**
 * The pull requests GitHub has under each of these tickets' keys: the open ones, and the ones
 * merged in the last 30 days (`mirror`, Home's own read; null when it could not be read). One
 * closed without merging is in neither list, and is not found. Without a list, the tickets
 * show what their notes name.
 */
export function namedIn(
  keys: readonly string[],
  teamKey: string,
  lists: readonly OpenList[],
  mirror: GitHubMirror | null,
): Map<string, NamedPull[]> {
  const wanted = new Set(keys);
  const byTicket = new Map<string, Map<string, NamedPull>>();
  const add = (key: string | null, named: NamedPull) => {
    if (key === null || !wanted.has(key)) return;
    const pulls = byTicket.get(key) ?? new Map<string, NamedPull>();
    pulls.set(keyOf(named.ask), named);
    byTicket.set(key, pulls);
  };
  for (const { target, pulls } of lists) {
    for (const pull of pulls ?? []) {
      add(ticketOf({ branch: pull.branch, title: pull.title }, teamKey), {
        ask: { owner: target.owner, name: target.name, number: pull.number, url: pull.url },
        pull: { number: pull.number, url: pull.url, state: "open", endedAt: null, mergedBy: null },
      });
    }
  }
  // After the open ones: a list from a moment ago may still hold one that was merged since.
  for (const { owner, name, pull } of mirror?.merged ?? []) {
    add(ticketOf(pull, teamKey), {
      ask: { owner, name, number: pull.number, url: pull.url },
      // The list does not say who merged it.
      pull: { number: pull.number, url: pull.url, state: "merged", endedAt: pull.mergedAt, mergedBy: null },
    });
  }
  return new Map([...byTicket].map(([key, pulls]) => [key, [...pulls.values()]]));
}

/** namedIn, read now: for a page that shows one ticket. */
export async function pullsNaming(deps: Deps, keys: readonly string[]): Promise<Map<string, NamedPull[]>> {
  if (keys.length === 0) return new Map();
  const [mirror, lists] = await Promise.all([readGitHub(deps).catch(() => null), openLists(deps)]);
  return namedIn(keys, deps.env.teamKey, lists, mirror);
}

/**
 * The pull requests GitHub has under each ticket's key, for buildHome, and how each stands,
 * added to `pulls`. A pull request the notes name was asked about by itself, which is the
 * newer answer: that one is kept.
 */
export function foundPulls(
  issues: readonly Pick<BoardIssue, "identifier">[],
  pulls: Map<string, PullState | null>,
  teamKey: string,
  lists: readonly OpenList[],
  mirror: GitHubMirror | null,
): Map<string, PullAsk[]> {
  const named = namedIn(
    issues.map((issue) => issue.identifier),
    teamKey,
    lists,
    mirror,
  );
  const found = new Map<string, PullAsk[]>();
  for (const [key, list] of named) {
    for (const { ask, pull } of list) if (!pulls.has(keyOf(ask))) pulls.set(keyOf(ask), pull);
    found.set(
      key,
      list.map(({ ask }) => ask),
    );
  }
  return found;
}
