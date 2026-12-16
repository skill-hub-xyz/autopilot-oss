/**
 * Autopilot may push only to branches named autopilot/<ticket-id>-<slug>.
 * The org is on GitHub Free, where branch rulesets are not available on private
 * repositories, so this rule is enforced here, in Autopilot's own code.
 */
export const BRANCH_PREFIX = "autopilot/";

const TICKET_KEY = /^[a-z0-9]+-[0-9]+$/;
const BRANCH_PATTERN = /^autopilot\/[a-z0-9]+-[0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BRANCH_LENGTH = 100;

export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, maxLength).replace(/-+$/g, "");
}

export function branchName(issueKey: string, title: string): string {
  const key = issueKey.toLowerCase();
  if (!TICKET_KEY.test(key)) throw new Error(`Unexpected ticket id: ${issueKey}`);
  const slug = slugify(title);
  return slug ? `${BRANCH_PREFIX}${key}-${slug}` : `${BRANCH_PREFIX}${key}`;
}

/**
 * A ticket's branch for one more round of work. The first round is the ticket's own name
 * (branchName); once that branch's pull request is merged or closed, a ticket sent again starts
 * afresh on `<that name>-2`, then `-3`, and so on: Autopilot never pushes over a branch or
 * deletes one. Every such name is still one of Autopilot's, and names its ticket the same way.
 */
export function roundBranch(base: string, round: number): string {
  if (!Number.isInteger(round) || round < 1 || round > MAX_ROUNDS) throw new Error(`Unexpected round: ${round}`);
  if (!isAutopilotBranch(base)) throw new Error(`Not one of Autopilot's branches: ${base}`);
  if (round === 1) return base;
  const suffix = `-${round}`;
  return `${base.slice(0, MAX_BRANCH_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

/** How many rounds a ticket may have in one repository before a person has to tidy its branches. */
export const MAX_ROUNDS = 50;

/** The ticket key one of Autopilot's branches is for, in Linear's letter case: "ENG-42". Null for any other branch. */
export function ticketOfBranch(name: unknown): string | null {
  if (!isAutopilotBranch(name)) return null;
  const key = /^autopilot\/([a-z0-9]+)-([0-9]+)(?:-|$)/.exec(name);
  return key ? `${key[1]!.toUpperCase()}-${key[2]}` : null;
}

/** Whether a branch is one of Autopilot's for this ticket, in any round. */
export function isTicketBranch(name: unknown, issueKey: string): name is string {
  return ticketOfBranch(name) === issueKey.toUpperCase();
}

export function isAutopilotBranch(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_BRANCH_LENGTH && BRANCH_PATTERN.test(name);
}

/** The value Autopilot passes as ECS `startedBy`, so a ticket's task can be found again. */
export function startedByFor(issueKey: string): string {
  const key = issueKey.toLowerCase();
  if (!TICKET_KEY.test(key)) throw new Error(`Unexpected ticket id: ${issueKey}`);
  return `autopilot/${key}`;
}

/**
 * What ECS records as having started a task that belongs to no ticket: its kind. A ticket's
 * key always has a number, so the two never meet.
 */
export function startedByForTask(kind: string): string {
  if (!/^[a-z][a-z-]{1,20}$/.test(kind)) throw new Error(`Unexpected task kind: ${kind}`);
  return `autopilot/task-${kind}`;
}
