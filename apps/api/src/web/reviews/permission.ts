import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { actAsPerson } from "../team/github-token";

/**
 * Whether a person can write to a repository on GitHub, read with their own permission (the
 * person's read-only GraphQL: `repository { viewerPermission }`). A reviewer's Request changes
 * starts the agent only when they can: someone who can only read cannot push on GitHub, and must
 * not have the agent push for them through Autopilot. Someone who can write could have pushed the
 * change themselves. GitHub's permission is the only rule: an admin of Autopilot has none of its own.
 *
 * The Reviews card's read keeps an answer PERMISSION_KEEP_MS per person and repository, so the
 * card does not ask GitHub at every read. A review reads it afresh (`fresh`), and never trusts the
 * page. Not known (Autopilot cannot act as them, or GitHub did not answer) is null, and starts
 * nothing; it is not kept.
 */

/** How long the card's answer is kept, per person and repository. */
export const PERMISSION_KEEP_MS = 3 * 60_000;

/** The permissions that write to a repository. TRIAGE and READ do not. */
const WRITES = new Set(["ADMIN", "MAINTAIN", "WRITE"]);

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { viewerPermission pullRequest(number: $number) { number } }
}`;

const memories = new WeakMap<Deps, Map<string, { at: number; writes: boolean }>>();

function memoryOf(deps: Deps): Map<string, { at: number; writes: boolean }> {
  let memory = memories.get(deps);
  if (!memory) {
    memory = new Map();
    memories.set(deps, memory);
  }
  return memory;
}

/**
 * True when GitHub lets the person write to the repository, false when it does not, null when it
 * did not say. `pull` is one of the repository's pull requests: the read names one.
 */
export async function canWrite(
  deps: Deps,
  who: { id: number; login: string },
  repo: { owner: string; name: string },
  pull: number,
  options: { fresh?: boolean } = {},
): Promise<boolean | null> {
  const key = `${who.id}:${repo.owner}/${repo.name}`.toLowerCase();
  const memory = memoryOf(deps);
  const held = memory.get(key);
  if (!options.fresh && held && deps.now() - held.at < PERMISSION_KEEP_MS) return held.writes;
  try {
    const act = await actAsPerson(deps, who, repo);
    if (!act.ok) return null;
    const read = await act.github.readPull<{ repository?: { viewerPermission?: unknown } | null }>({ pull, query: QUERY });
    const permission = read.repository?.viewerPermission;
    if (typeof permission !== "string") return null;
    const writes = WRITES.has(permission);
    memory.set(key, { at: deps.now(), writes });
    return writes;
  } catch (error) {
    deps.recent.note("github-permission", `${who.login}'s permission on ${repo.name} was not read: ${safeReason(error)}`);
    return null;
  }
}
