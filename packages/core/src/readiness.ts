import { mapTitleToRepo, withoutLeadingTags } from "./repos";
import type { Readiness } from "./web";

/**
 * Whether Autopilot could take a ticket now, by rules on what the ticket says and where it
 * stands in Linear. No model is asked, so it costs nothing and gives the same answer every
 * time. Each answer comes with its reason, so a person can see where a rule is wrong.
 *
 * The rules are tried in order and the first that fits decides. They were set against the
 * ENG team's open tickets on 2026-12-05.
 *
 * The backlog on Home and the ticket draft on New task use the same rules. Home's backlog and
 * the Send sheet also give them Figma's state: a UI ticket that links a design waits for Figma
 * to be connected. Browser-safe: the web app may use this file too.
 */

/** Under this many characters a description is too thin to act on. */
export const SHORT_TICKET_CHARS = 150;
/** Past this many characters a ticket most likely holds more than one run's work. */
export const LONG_TICKET_CHARS = 6_000;
/** Past this many list items and table rows a ticket is a list of tasks, not one task. */
export const MANY_TASKS = 15;

/**
 * Words in a title that name infrastructure or access to production. Autopilot changes the
 * code of app repositories and leaves infrastructure as code alone. Only the title is
 * read: app work talks about deploys and secrets in its description too.
 */
const INFRASTRUCTURE =
  /\b(iac|infra|infrastructure|terraform|iam|vpc|waf|alb|load balancer|dns|route ?53|cloudfront|ssl|tls|rds|s3 bucket|secrets?|redeploy)\b/i;

/** A title that asks a question instead of naming a change. */
const QUESTION =
  /^(investigate|explore|research|spike|decide|figure out|look into|evaluate|discuss)\b|\?\s*$/i;

/** The ways a ticket says how to tell it is done. */
const DONE_WHEN =
  /acceptance criteria|done when|definition of done|expected (result|behaviou?r)|success criteria|^\s*[-*+]\s+\[[ xX]\]/im;

/** A link to a design in Figma. Settings counts the open tickets that have one by the same rule. */
export const FIGMA_LINK = /\bfigma\.com\//i;

/**
 * Figma's remote MCP server's host. It takes no token: only a sign-in in a browser, from the
 * apps Figma lists. A worker has no browser, so runs read designs through FIGMA_API_URL.
 */
export const FIGMA_MCP_HOST = "mcp.figma.com";

/**
 * Figma's REST API, which takes a personal access token. Settings sets Figma up at this
 * address, and a run's gate answers Claude Code's MCP requests for it itself, with tools that
 * read designs through it (apps/worker/src/figma.ts).
 */
export const FIGMA_API_URL = "https://api.figma.com/";
export const FIGMA_API_HOST = "api.figma.com";

/** Whether a server's address is Figma's REST API. */
export function isFigmaApi(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.host === FIGMA_API_HOST;
  } catch {
    return false;
  }
}

/**
 * Whether a server's address is Figma's MCP server, which no token opens. Settings moves a
 * server there to FIGMA_API_URL, with its token (apps/api/src/web/settings/actions.ts).
 */
export function isFigmaMcp(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.host === FIGMA_MCP_HOST;
  } catch {
    return false;
  }
}

/** Figma's server, as Settings sets it up: the id figma, or one of Figma's own hosts. */
export function isFigmaServer(server: { id: string; url: string }): boolean {
  if (server.id === "figma") return true;
  try {
    const host = new URL(server.url).host;
    return host === FIGMA_MCP_HOST || host === FIGMA_API_HOST;
  } catch {
    return false;
  }
}

/**
 * The heading over a person's answers to Claude's questions, as the web app writes them into
 * the ticket's description: a run reads the description, not the comments.
 */
export const ANSWERS_HEADING = "## Answers to Claude's questions";

/**
 * How many answers to Claude's questions a description holds: one heading each. The
 * description is anyone's to edit, so this counts what it says, not who answered.
 */
export function answersIn(description: string): number {
  return description.split("\n").filter((line) => line.trim() === ANSWERS_HEADING).length;
}

/** A line of a list: "- item", "* item", "1. item". */
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/;
/** A table's row, and the line under its header. */
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|[\s:|-]+\|\s*$/;

export interface Judgment {
  readiness: Readiness;
  /** A few words, short enough for a table cell. */
  reason: string;
}

/** What the rules read of a ticket. A draft that is not in Linear yet is "unstarted" with no children. */
export interface Judged {
  title: string;
  description: string;
  /** Linear's kind of state, such as "started". */
  stateType: string;
  /** How many child tickets it has. */
  children: number;
  /**
   * Whether Figma is connected: a run sees a design only through Figma's server. Null when
   * that is not known. Left out, as for a draft, the ticket is judged without it.
   */
  figma?: boolean | null;
}

/** A UI ticket that links a design: its title does not pin it to the backend. */
function needsDesign(issue: Judged): boolean {
  return mapTitleToRepo(issue.title)?.target.kind !== "backend" && FIGMA_LINK.test(issue.description);
}

export function judge(issue: Judged): Judgment {
  const title = withoutLeadingTags(issue.title).trim();
  const description = issue.description.trim();

  if (issue.stateType === "started") {
    return { readiness: "not_suitable", reason: "In progress in Linear" };
  }
  if (issue.children > 0) {
    const tickets = issue.children === 1 ? "1 ticket" : `${issue.children} tickets`;
    return { readiness: "not_suitable", reason: `Split into ${tickets}` };
  }
  if (INFRASTRUCTURE.test(issue.title)) {
    return { readiness: "not_suitable", reason: "Infrastructure work" };
  }
  if (description === "") {
    return { readiness: "needs_input", reason: "No description" };
  }
  if (QUESTION.test(title)) {
    return { readiness: "needs_input", reason: "Asks a question" };
  }
  if (description.length < SHORT_TICKET_CHARS) {
    return { readiness: "needs_input", reason: "Too short to act on" };
  }
  if (description.length > LONG_TICKET_CHARS) {
    return { readiness: "needs_input", reason: "Too long for one run" };
  }
  if (tasksIn(description) > MANY_TASKS) {
    return { readiness: "needs_input", reason: "Many tasks: split it" };
  }
  if (!DONE_WHEN.test(description)) {
    return { readiness: "needs_input", reason: "No acceptance criteria" };
  }
  // Not known is not the same as not connected: the ticket is not held back for it.
  if (issue.figma === false && needsDesign(issue)) {
    return { readiness: "needs_input", reason: "Has Figma links, but Figma is not connected" };
  }
  if (issue.figma === null && needsDesign(issue)) {
    return { readiness: "ready", reason: "Has Figma links, but Figma could not be checked" };
  }
  return { readiness: "ready", reason: "Has acceptance criteria" };
}

/**
 * Whether a coding session may start on a ticket the rules judged so. A session asks the
 * person for what a ticket leaves out, on its page, and waits for the answer: so a ticket that
 * needs input starts all the same, whatever it lacks. A ticket that is not suitable does not:
 * a person has it in progress in Linear, it is split into tickets of its own (they start, not
 * it), or it is infrastructure, which Autopilot leaves alone. Nor does a readiness this
 * version does not know.
 */
export function canStart(judgment: { readiness: string }): boolean {
  return judgment.readiness === "ready" || judgment.readiness === "needs_input";
}

/** How many list items and table rows a description has. A table's header is not counted. */
export function tasksIn(description: string): number {
  let count = 0;
  let headerNext = false;
  for (const line of description.split("\n")) {
    if (TABLE_RULE.test(line)) {
      // The line above was the table's header, and it was counted. Take it back.
      if (headerNext) count--;
      headerNext = false;
      continue;
    }
    const row = TABLE_ROW.test(line);
    if (row || LIST_ITEM.test(line)) count++;
    headerNext = row;
  }
  return count;
}

/**
 * The order to offer ready tickets in: the most urgent first, a ticket without a priority
 * last, and the most recently changed first among equals.
 */
export function byUrgency(
  a: { priority: number; updatedAt: string },
  b: { priority: number; updatedAt: string },
): number {
  const rank = (priority: number) => (priority >= 1 && priority <= 4 ? priority : 5);
  return (
    rank(a.priority) - rank(b.priority) ||
    (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
  );
}
