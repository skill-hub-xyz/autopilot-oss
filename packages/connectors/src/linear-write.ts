import { createHash } from "node:crypto";
import { HttpError, requestJson, type FetchLike } from "./http";

/**
 * Linear, as New task, the Fix flow, the Send sheet and Runners use it: tickets made and
 * changed, and the reads those need. Every ticket Autopilot makes is made here, under an id
 * fixed by what it is for (fixedTicketId, createOnce). Linear records the API key's owner as
 * the creator of every ticket made here: there is no way to make one on behalf of the person
 * at the screen.
 */

const ENDPOINT = "https://api.linear.app/graphql";

/** Linear gives at most this many in one answer. */
export const LINEAR_PAGE = 250;

/** One ticket, with what the readiness rules read and what the Send sheet shows. */
export interface LinearTicket {
  id: string;
  /** For example ENG-123. */
  identifier: string;
  title: string;
  description: string;
  url: string;
  teamKey: string;
  /** The kind of state it is in: "backlog", "unstarted", "started", "completed", "canceled"… */
  stateType: string;
  labels: string[];
  /** How many child tickets it has, counted up to 50. */
  children: number;
  /** In Linear's trash: deleted, and gone for good after Linear's grace period. */
  trashed: boolean;
  /** Archived: it still exists, but lists leave it out. A trashed ticket is archived too. */
  archived: boolean;
}

export interface NewTicket {
  /**
   * The ticket's id, a UUID v4 (IssueCreateInput.id). Linear makes one when it is left out.
   * Linear refuses a second ticket under an id it has, so a ticket made under a fixed id is
   * made once, however often it is asked for.
   */
  id?: string;
  teamId: string;
  title: string;
  description: string;
  /** Makes it a child of that ticket. */
  parentId?: string;
  labelIds?: string[];
  /** Assigns it to that person, by Linear's id for them: whoever made it in New task. */
  assigneeId?: string;
}

export interface MadeTicket {
  id: string;
  identifier: string;
  url: string;
}

export interface TicketCount {
  /** The workspace's tickets that are not archived, counted up to one page. */
  used: number;
  /** There are more than one page holds. */
  more: boolean;
  /** Who the API key belongs to: Linear's creator of every ticket made with it. Null: no name. */
  viewer: string | null;
}

const TICKET_QUERY = `query AutopilotTicket($id: String!) {
  issue(id: $id) {
    id identifier title description url trashed archivedAt
    team { key }
    state { type }
    labels(first: 50) { nodes { name } }
    children(first: 50) { nodes { id } }
  }
}`;

const TEAM_QUERY = `query AutopilotTeam($key: String!) {
  teams(first: 1, filter: { key: { eq: $key } }) { nodes { id key } }
}`;

/** The team's label of that name, and any of the workspace's: Linear has both kinds. */
const LABEL_QUERY = `query AutopilotLabel($name: String!) {
  issueLabels(first: 20, filter: { name: { eqIgnoreCase: $name } }) {
    nodes { id name team { key } }
  }
}`;

const CREATE_MUTATION = `mutation AutopilotCreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id identifier url } }
}`;

const UPDATE_MUTATION = `mutation AutopilotUpdateIssue($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success }
}`;

const ADD_LABEL_MUTATION = `mutation AutopilotAddLabel($id: String!, $labelId: String!) {
  issueAddLabel(id: $id, labelId: $labelId) { success }
}`;

/**
 * The Free plan counts the workspace's tickets that are not archived, and Linear leaves the
 * archived ones out of a list unless it is asked for them. Only ids, so one page is cheap.
 */
const COUNT_QUERY = `query AutopilotTicketCount($first: Int!) {
  viewer { name }
  issues(first: $first) { nodes { id } pageInfo { hasNextPage } }
}`;

interface GraphQlResponse<T> {
  data?: T;
  errors?: { message?: string }[];
}

interface RawTicket {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  team: { key: string } | null;
  state: { type: string | null } | null;
  labels: { nodes: { name: string | null }[] } | null;
  children: { nodes: { id: string }[] } | null;
  trashed: boolean | null;
  archivedAt: string | null;
}

/** Linear's GraphQL API with a personal API key, which goes in the Authorization header as is. */
export class LinearWriter {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await requestJson<GraphQlResponse<T>>(
      "Linear",
      ENDPOINT,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: this.apiKey },
        body: JSON.stringify({ query, variables }),
      },
      { fetchImpl: this.fetchImpl },
    );
    if (response.errors?.length) {
      const messages = response.errors.map((e) => e.message ?? "unknown error").join("; ");
      throw new Error(`Linear: ${messages}`);
    }
    if (!response.data) throw new Error("Linear: empty response");
    return response.data;
  }

  /**
   * By its key (ENG-123) or its id. Null when Linear has no such ticket. Linear hands back a
   * ticket that is archived or in the trash too, and says so.
   */
  async ticket(id: string): Promise<LinearTicket | null> {
    let raw: { issue: RawTicket | null };
    try {
      raw = await this.graphql<{ issue: RawTicket | null }>(TICKET_QUERY, { id });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const issue = raw.issue;
    if (!issue) return null;
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description ?? "",
      url: issue.url,
      teamKey: issue.team?.key ?? "",
      stateType: issue.state?.type ?? "",
      labels: (issue.labels?.nodes ?? []).map((label) => label.name ?? "").filter(Boolean),
      children: issue.children?.nodes?.length ?? 0,
      trashed: issue.trashed === true,
      archived: issue.archivedAt !== null && issue.archivedAt !== undefined,
    };
  }

  /** The team's id, which a new ticket needs. Null when the key can see no such team. */
  async teamId(key: string): Promise<string | null> {
    const raw = await this.graphql<{ teams: { nodes: { id: string; key: string }[] } | null }>(
      TEAM_QUERY,
      { key },
    );
    return raw.teams?.nodes?.find((team) => team.key === key)?.id ?? null;
  }

  /** The team's label of that name, or else the workspace's. Null when there is neither. */
  async labelId(teamKey: string, name: string): Promise<string | null> {
    const raw = await this.graphql<{
      issueLabels: { nodes: { id: string; name: string; team: { key: string } | null }[] } | null;
    }>(LABEL_QUERY, { name });
    const labels = raw.issueLabels?.nodes ?? [];
    const label = labels.find((l) => l.team?.key === teamKey) ?? labels.find((l) => l.team === null);
    return label?.id ?? null;
  }

  /** Makes a ticket. A ticket made with a label on it is a label added, as far as webhooks go. */
  async create(ticket: NewTicket): Promise<MadeTicket> {
    const input: Record<string, unknown> = {
      teamId: ticket.teamId,
      title: ticket.title,
      description: ticket.description,
    };
    if (ticket.id) input.id = ticket.id;
    if (ticket.parentId) input.parentId = ticket.parentId;
    if (ticket.labelIds?.length) input.labelIds = ticket.labelIds;
    if (ticket.assigneeId) input.assigneeId = ticket.assigneeId;
    const raw = await this.graphql<{
      issueCreate: { success: boolean; issue: MadeTicket | null } | null;
    }>(CREATE_MUTATION, { input });
    const made = raw.issueCreate?.issue;
    if (!raw.issueCreate?.success || !made?.id || !made.identifier) {
      throw new Error("Linear: the ticket was not created");
    }
    return { id: made.id, identifier: made.identifier, url: made.url };
  }

  /** Changes a ticket's title and description, and nothing else. */
  async update(id: string, change: { title: string; description: string }): Promise<void> {
    const raw = await this.graphql<{ issueUpdate: { success: boolean } | null }>(UPDATE_MUTATION, {
      id,
      input: { title: change.title, description: change.description },
    });
    if (!raw.issueUpdate?.success) throw new Error("Linear: the ticket was not changed");
  }

  /** Puts a label on a ticket. A label it has already is no change. */
  async addLabel(id: string, labelId: string): Promise<void> {
    const raw = await this.graphql<{ issueAddLabel: { success: boolean } | null }>(
      ADD_LABEL_MUTATION,
      { id, labelId },
    );
    if (!raw.issueAddLabel?.success) throw new Error("Linear: the label was not added");
  }

  /** How many tickets count against the plan, up to one page of them, and whose key this is. */
  async ticketCount(): Promise<TicketCount> {
    const raw = await this.graphql<{
      viewer: { name: string | null } | null;
      issues: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean } | null } | null;
    }>(COUNT_QUERY, { first: LINEAR_PAGE });
    if (!raw.issues || !raw.viewer) throw new Error("Linear: the tickets could not be counted");
    return {
      used: raw.issues.nodes?.length ?? 0,
      more: raw.issues.pageInfo?.hasNextPage === true,
      viewer: raw.viewer.name?.trim() || null,
    };
  }
}

/**
 * A ticket's id made from `seed`: a UUID v4, as Linear takes one (IssueCreateInput.id), made
 * from a hash rather than at random, so the same seed gives the same id every time. Linear
 * refuses a second ticket under an id it has, so a ticket made under one is made once,
 * however often it is asked for.
 */
export function fixedTicketId(seed: string): string {
  const bytes = createHash("sha256").update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What making a ticket once asks of Linear. LinearWriter does both. */
export interface TicketMaking {
  ticket(keyOrId: string): Promise<LinearTicket | null>;
  create(ticket: NewTicket): Promise<MadeTicket>;
}

/** A ticket made just now, or the one Linear had under its id already, as Linear has it. */
export type MadeOnce = { made: true; ticket: MadeTicket } | { made: false; ticket: LinearTicket };

/**
 * Makes a ticket under its fixed id, once. When Linear refuses it and has a ticket under that
 * id, that ticket is the answer: another call made it at the same moment, or an earlier one
 * did and its answer was lost. Why Linear refused does not matter then. When Linear has none,
 * its refusal stands. A ticket found is handed back whole, to tell whether it can still be
 * gone on with: it may be closed, or in the trash, by now.
 */
export async function createOnce(linear: TicketMaking, ticket: NewTicket & { id: string }): Promise<MadeOnce> {
  try {
    return { made: true, ticket: await linear.create(ticket) };
  } catch (error) {
    const found = await linear.ticket(ticket.id).catch(() => null);
    if (found === null || found.id !== ticket.id) throw error;
    return { made: false, ticket: found };
  }
}

function isNotFound(error: unknown): boolean {
  const text =
    error instanceof HttpError ? error.bodySnippet : error instanceof Error ? error.message : "";
  return /entity not found|not found/i.test(text);
}
