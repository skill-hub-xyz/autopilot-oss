import { ticketFilesOf, type TicketFile } from "@autopilot/core";
import { HttpError, requestJson, type FetchLike } from "./http";

const ENDPOINT = "https://api.linear.app/graphql";

export interface LinearIssue {
  id: string;
  /** For example ENG-123. */
  identifier: string;
  title: string;
  description: string;
  url: string;
  teamKey: string;
  labels: { id: string; name: string }[];
  /** The kind of state it is in: "backlog", "unstarted", "started", "completed", "canceled"… */
  stateType?: string;
  /** How many child tickets it has, counted up to 50: a ticket split into parts has some. */
  children?: number;
  /** Who it is assigned to in Linear. Null: nobody. Left out: not asked. */
  assignee?: LinearAssignee | null;
  /** Linear's id for who created it. Null: no person (an integration, say). Left out: not asked. */
  creator?: string | null;
}

/** A ticket's assignee, as Linear has them: their id, and the name a person reads. */
export interface LinearAssignee {
  id: string;
  name: string;
}

/** The fields that give a ticket's assignee: a person who has no name gives their display name. */
const ASSIGNEE_FIELDS = `assignee { id name displayName }`;

type RawAssignee = { id?: string | null; name?: string | null; displayName?: string | null } | null | undefined;

/** The assignee as Autopilot keeps them. Null: nobody, or Linear gave no id. */
export function assigneeOf(raw: RawAssignee): LinearAssignee | null {
  if (!raw || typeof raw.id !== "string" || raw.id === "") return null;
  return { id: raw.id, name: raw.name || raw.displayName || "someone" };
}

type RawCreator = { id?: string | null } | null | undefined;

/** Who created a ticket, by Linear's id: whose it is when nobody has it and nobody sent it. Null: no person. */
export function creatorOf(raw: RawCreator): string | null {
  return raw && typeof raw.id === "string" && raw.id !== "" ? raw.id : null;
}

/** Whose a ticket is in Linear: its assignee, and who created it. */
export interface TicketPeople {
  assignee: LinearAssignee | null;
  /** Linear's id for who created it. Null: no person. */
  creator: string | null;
}

interface GraphQlResponse<T> {
  data?: T;
  errors?: { message?: string }[];
}

const ISSUE_FIELDS = `id identifier title description url team { key } labels { nodes { id name } } state { type } children(first: 50) { nodes { id } } ${ASSIGNEE_FIELDS} creator { id }`;

const ISSUE_QUERY = `query AutopilotIssue($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} }
}`;

/** Any one ticket of a team, with the same fields. The self-check uses it. */
const SAMPLE_QUERY = `query AutopilotSample($team: String!) {
  issues(first: 1, filter: { team: { key: { eq: $team } } }) { nodes { ${ISSUE_FIELDS} } }
}`;

/**
 * The comments the key's own account wrote on a ticket. Autopilot comments with this key. With
 * a bucket or a volume, the API reads its notes from its own record of them, and Linear's copy is
 * a timeline (own-notes.ts in the API); without one, what it reads back here steers it: which
 * run has ended, what the plan is. So nobody else's comment is ever returned here, whatever it
 * says. The board query below has the same rule.
 *
 * 250 is the largest page Linear gives. A ticket with more comments than that is not expected.
 */
const COMMENTS_QUERY = `query AutopilotComments($id: String!) {
  issue(id: $id) {
    comments(first: 250, filter: { user: { isMe: { eq: true } } }) { nodes { body createdAt } }
  }
}`;

/**
 * Every comment on a ticket, whoever wrote it, with its id, and whether the key's own account
 * did. Linear lists comments newest first, so this is the newest 250. Only coding runs that add
 * to their pull request read it, for what people asked: never for how a run stands. The API puts
 * its own record's notes in place of those it names by id (own-notes.ts).
 */
const ALL_COMMENTS_QUERY = `query AutopilotAllComments($id: String!) {
  issue(id: $id) {
    comments(first: 250) { nodes { id body createdAt user { isMe } } }
  }
}`;

const COMMENT_MUTATION = `mutation AutopilotComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success }
}`;

/**
 * The comments the key's own account wrote on a ticket, with their ids: what Autopilot's own copy
 * of its notes is first made from (own-notes.ts in the API). The newest 250, as COMMENTS_QUERY.
 */
const OWN_COMMENTS_QUERY = `query AutopilotOwnComments($id: String!) {
  issue(id: $id) {
    comments(first: 250, filter: { user: { isMe: { eq: true } } }) { nodes { id body createdAt } }
  }
}`;

/** A note, under the id Autopilot gives it, or under Linear's own when none is given: Linear names it. */
const NOTE_MUTATION = `mutation AutopilotNote($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id } }
}`;

/** One comment by its id, and the ticket it is on: whether a note sent under that id got there. */
const COMMENT_BY_ID_QUERY = `query AutopilotCommentById($id: String!) {
  comment(id: $id) { id issue { id } }
}`;

const VIEWER_QUERY = `query AutopilotViewer { viewer { id name } }`;

/** The team's people, to match or pick each person's Linear account. 250 is Linear's largest page. */
const TEAM_PEOPLE_QUERY = `query AutopilotTeamPeople($team: String!) {
  teams(first: 1, filter: { key: { eq: $team } }) { nodes { members(first: 250) { nodes { id name displayName email avatarUrl active } } } }
}`;

/** A person in a Linear team, as Autopilot shows them. */
export interface LinearTeamPerson {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
  /** The short name they go by in Linear, when it is not their name. Used to match them. */
  displayName?: string | null;
}

/**
 * The tickets that carry a label, most recently changed first, each with the comments that
 * the key's own account wrote and that begin with a marker. Autopilot comments with this
 * key, so those are its own notes: nobody else's comment is ever returned here, whatever
 * it says. With a bucket or a volume, the API reads the notes from its own record instead, and
 * uses these only for a ticket whose record is not made yet (own-notes.ts).
 *
 * Linear lists comments newest first, so `first` asks for the newest ones. `last` would be
 * the oldest: tried against the real API on 2026-12-04.
 */
/** Which tickets are Autopilot's board: the team's, with the label. The board and the light list of it both go by it. */
const BOARD_FILTER = "{ team: { key: { eq: $team } }, labels: { name: { eqIgnoreCase: $label } } }";

const BOARD_QUERY = `query AutopilotBoard($team: String!, $label: String!, $marker: String!, $first: Int!, $notes: Int!) {
  issues(
    first: $first
    orderBy: updatedAt
    filter: ${BOARD_FILTER}
  ) {
    nodes {
      id identifier title url updatedAt completedAt canceledAt
      state { type }
      assignee { id name displayName }
      creator { id }
      comments(first: $notes, filter: { user: { isMe: { eq: true } }, body: { startsWith: $marker } }) {
        nodes { id body createdAt }
      }
    }
  }
}`;

/**
 * The same tickets as the board, every one of them, a page at a time: only which they are, their
 * state's type, and when each was completed or cancelled. For Insights, to tell a ticket taken off
 * Autopilot in Linear from one that is only older than the board shows.
 *
 * In the order they were created, not changed: a ticket's place in that order never moves, so one
 * that changes while the pages are read is not carried from a page still to come onto one already
 * read, and missed.
 */
const LABELLED_QUERY = `query AutopilotLabelled($team: String!, $label: String!, $first: Int!, $after: String) {
  issues(
    first: $first
    after: $after
    orderBy: createdAt
    filter: ${BOARD_FILTER}
  ) {
    nodes { identifier completedAt canceledAt state { type } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/**
 * The team's tickets on which the key's own account wrote a note beginning with the marker, changed
 * since a time, most recently changed first, a page at a time, each with its newest notes. For
 * Insights' fill of the past: a ticket taken off Autopilot has lost its label, and is still here.
 */
const PAST_QUERY = `query AutopilotPast($team: String!, $marker: String!, $since: DateTimeOrDuration!, $first: Int!, $notes: Int!, $after: String) {
  issues(
    first: $first
    after: $after
    orderBy: updatedAt
    filter: {
      team: { key: { eq: $team } }
      updatedAt: { gt: $since }
      comments: { some: { user: { isMe: { eq: true } }, body: { startsWith: $marker } } }
    }
  ) {
    nodes {
      id identifier title url updatedAt
      state { type }
      comments(first: $notes, filter: { user: { isMe: { eq: true } }, body: { startsWith: $marker } }) {
        nodes { id body createdAt }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

/**
 * The team's open tickets, most recently changed first: every kind of state but done,
 * cancelled and duplicate. Home judges each one by what it says, so the description comes
 * along. Linear's complexity limit leaves room for 100 with these fields: tried against the
 * real API on 2026-12-05.
 */
const OPEN_QUERY = `query AutopilotOpen($team: String!, $first: Int!) {
  issues(
    first: $first
    orderBy: updatedAt
    filter: {
      team: { key: { eq: $team } }
      state: { type: { nin: ["completed", "canceled", "duplicate"] } }
    }
  ) {
    nodes {
      id identifier title description url updatedAt priority
      state { name type }
      assignee { id name displayName }
      labels(first: 20) { nodes { name } }
      children(first: 20) { nodes { id } }
    }
    pageInfo { hasNextPage }
  }
}`;

/**
 * Some of the team's tickets by their numbers, each with its assignee and who created it: whose a
 * ticket is, for a screen that lists tickets the board did not bring (Team, step 2), and for
 * Insights' fill of the past. At most 50 a request.
 */
const ASSIGNEES_QUERY = `query AutopilotAssignees($team: String!, $numbers: [Float!]!, $first: Int!) {
  issues(first: $first, filter: { team: { key: { eq: $team } }, number: { in: $numbers } }) {
    nodes { identifier ${ASSIGNEE_FIELDS} creator { id } }
  }
}`;

/** The most tickets one request of their assignees asks for. */
export const ASSIGNEES_AT_ONCE = 50;

/** Assigns a ticket to one person (Linear's id for the user). Needs a key that may change tickets. */
const ASSIGN_MUTATION = `mutation AutopilotAssign($id: String!, $assignee: String!) {
  issueUpdate(id: $id, input: { assigneeId: $assignee }) { success }
}`;

/** The team's label of that name, and any of the workspace's: Linear has both kinds. */
const LABEL_QUERY = `query AutopilotLabel($name: String!) {
  issueLabels(first: 20, filter: { name: { eqIgnoreCase: $name } }) {
    nodes { id name team { key } }
  }
}`;

const ADD_LABEL_MUTATION = `mutation AutopilotAddLabel($id: String!, $labelId: String!) {
  issueAddLabel(id: $id, labelId: $labelId) { success }
}`;

/**
 * The tickets that block one ticket. Linear keeps a relation once, on its source: for a "blocks"
 * relation the source (`issue`) blocks the target (`relatedIssue`). A ticket's `relations` are
 * those it is the source of, so the ones it blocks; its `inverseRelations` are those it is the
 * target of, and the "blocks" ones among them name the tickets that block it. From Linear's
 * schema (IssueRelation, Issue.inverseRelations), read 2026-12-11. Archived relations are left
 * out, as Linear does by default.
 */
const BLOCKED_BY_QUERY = `query AutopilotBlockedBy($id: String!) {
  issue(id: $id) {
    state { type }
    labels { nodes { name } }
    inverseRelations(first: 50) {
      nodes { type issue { id identifier title url team { key } state { type } } }
    }
  }
}`;

/**
 * The tickets linked to one ticket: the one it is a part of (its parent), those that block it (the
 * "blocks" relations it is the target of), and those related to it ("related" relations, kept on
 * whichever ticket was their source, so read both ways). From Linear's schema (Issue.parent,
 * Issue.relations, Issue.inverseRelations), as BLOCKED_BY_QUERY.
 */
const LINKED_QUERY = `query AutopilotLinked($id: String!) {
  issue(id: $id) {
    parent { id identifier title url team { key } state { type } }
    relations(first: 50) {
      nodes { type relatedIssue { id identifier title url team { key } state { type } } }
    }
    inverseRelations(first: 50) {
      nodes { type issue { id identifier title url team { key } state { type } } }
    }
  }
}`;

/**
 * A ticket's text and its attachments, for its pictures and files (core's ticket-files.ts). Sent
 * with the header `public-file-urls-expire-in`, Linear answers the addresses of the uploads in the
 * text and of the attachments signed: they open without the key, for that many seconds.
 */
const FILES_QUERY = `query AutopilotTicketFiles($id: String!) {
  issue(id: $id) {
    identifier
    description
    attachments(first: 50) { nodes { title url } }
  }
}`;

/** One ticket's notes, as many as Linear gives in one answer: the newest 250. */
const NOTES_QUERY = `query AutopilotNotes($id: String!, $marker: String!) {
  issue(id: $id) {
    comments(first: 250, filter: { user: { isMe: { eq: true } }, body: { startsWith: $marker } }) {
      nodes { id body createdAt }
    }
  }
}`;

/** A comment on a ticket, by anyone. */
export interface LinearComment {
  /** Linear's id for it: the id Autopilot gave its own notes (own-notes.ts in the API). */
  id: string;
  body: string;
  /** ISO 8601 */
  createdAt: string;
  /**
   * Written by the key's own account: Autopilot's notes, and what the web app posts for a
   * person (Request changes). Linear's isMe.
   */
  mine: boolean;
}

/** A ticket that blocks another, as Linear has it now. */
export interface BlockingIssue {
  id: string;
  /** For example ENG-123. */
  identifier: string;
  title: string;
  url: string;
  teamKey: string;
  /** Linear's kind of state: "backlog", "unstarted", "started", "completed", "canceled"… */
  stateType: string;
}

/** The tickets linked to one ticket in Linear: what it is a part of, what blocks it, and what is related to it. */
export interface LinkedTickets {
  /** The ticket this one is a part of: its parent. Left out when it has none. */
  parent?: BlockingIssue;
  blockedBy: BlockingIssue[];
  related: BlockingIssue[];
}

/** A ticket as a relation names it, as Linear gives it. */
type RelatedNode = {
  id: string;
  identifier: string;
  title: string | null;
  url: string;
  team: { key: string } | null;
  state: { type: string } | null;
} | null;

const blockingOf = (node: NonNullable<RelatedNode>): BlockingIssue => ({
  id: node.id,
  identifier: node.identifier,
  title: node.title ?? "",
  url: node.url,
  teamKey: node.team?.key ?? "",
  stateType: node.state?.type ?? "",
});

/** A ticket's pictures and files, as its text and its attachments have them (ticketFiles). */
export interface TicketFilesRead {
  /** Its key, such as ENG-12. */
  identifier: string;
  files: TicketFile[];
}

/** A ticket's state, its labels and the tickets that block it: what a held ticket is looked at for, in one request. */
export interface TicketBlocks {
  /** Linear's kind of state. */
  stateType: string;
  /** Its labels' names. */
  labels: string[];
  blockers: BlockingIssue[];
}

/** A ticket as the web app shows it: where it stands in Linear, and Autopilot's notes on it. */
export interface BoardIssue {
  id: string;
  /** For example ENG-123. */
  identifier: string;
  title: string;
  url: string;
  /** ISO 8601 */
  updatedAt: string;
  /** Linear's kind of state: triage, backlog, unstarted, started, completed or canceled. */
  stateType: string;
  /** When it was completed or cancelled, ISO 8601, as the board gives it. Null or left out: not, or not asked. */
  overAt?: string | null;
  /** Who it is assigned to. Null: nobody. Left out: not asked. */
  assignee?: LinearAssignee | null;
  /** Linear's id for who created it. Null: no person. Left out: not asked. */
  creator?: string | null;
  /** Oldest first. */
  notes: BoardNote[];
}

/** One of the board's tickets, read lightly: which it is, and how it stands. */
export interface LabelledTicket {
  identifier: string;
  /** Linear's kind of state, as on BoardIssue. */
  stateType: string;
  /** When it was completed or cancelled, ISO 8601. Null: not. */
  overAt: string | null;
}

/** An open ticket, with what Home needs to judge whether Autopilot could take it. */
export interface OpenIssue {
  id: string;
  /** For example ENG-123. */
  identifier: string;
  title: string;
  description: string;
  url: string;
  /** ISO 8601 */
  updatedAt: string;
  /** 1 is urgent, 4 is low, 0 is none. */
  priority: number;
  /** Who it is assigned to, by their Linear username. Null when nobody is. */
  assignee?: string | null;
  /** The same person, by Linear's id and name. Null when nobody is; left out when not asked. */
  assignedTo?: LinearAssignee | null;
  /** The state's own name, such as "In Progress", and its kind, such as "started". */
  stateName: string;
  stateType: string;
  labels: string[];
  /** How many child tickets it has, counted up to 20. */
  children: number;
}

export interface BoardNote {
  id: string;
  body: string;
  /** ISO 8601 */
  createdAt: string;
}

/**
 * Linear's GraphQL API with a personal API key. Linear's docs: the key goes in the
 * Authorization header as is, without "Bearer".
 */
export class LinearClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private async graphql<T>(query: string, variables: Record<string, unknown>, extra: Record<string, string> = {}): Promise<T> {
    const response = await requestJson<GraphQlResponse<T>>(
      "Linear",
      ENDPOINT,
      {
        method: "POST",
        headers: { ...extra, "content-type": "application/json", authorization: this.apiKey },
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

  /** Accepts the issue UUID or its key (ENG-123). Null when Linear has no such issue. */
  async getIssue(id: string): Promise<LinearIssue | null> {
    let raw: { issue: RawIssue | null };
    try {
      raw = await this.graphql<{ issue: RawIssue | null }>(ISSUE_QUERY, { id });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    return raw.issue ? toIssue(raw.issue) : null;
  }

  /** One ticket of the team, or null when the key can see none. */
  async sampleIssue(teamKey: string): Promise<LinearIssue | null> {
    const raw = await this.graphql<{ issues: { nodes: RawIssue[] } | null }>(SAMPLE_QUERY, {
      team: teamKey,
    });
    const first = raw.issues?.nodes?.[0];
    return first ? toIssue(first) : null;
  }

  /** The text of the comments this key's account wrote on the ticket, oldest first. */
  async commentBodies(issueId: string): Promise<string[]> {
    const raw = await this.graphql<{
      issue: {
        comments: { nodes: { body: string | null; createdAt?: string | null }[] } | null;
      } | null;
    }>(COMMENTS_QUERY, { id: issueId });
    const when = (comment: { createdAt?: string | null }) => Date.parse(comment.createdAt ?? "") || 0;
    return (raw.issue?.comments?.nodes ?? [])
      .map((comment, index) => ({ comment, index }))
      .sort((a, b) => when(a.comment) - when(b.comment) || a.index - b.index)
      .map(({ comment }) => comment.body ?? "");
  }

  /** The comments this key's account wrote on the ticket, with their ids, oldest first. Null when Linear has no such ticket. */
  async ownComments(issueId: string): Promise<BoardNote[] | null> {
    let raw: { issue: { comments: { nodes: { id: string; body: string | null; createdAt: string }[] } | null } | null };
    try {
      raw = await this.graphql(OWN_COMMENTS_QUERY, { id: issueId });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    return raw.issue ? oldestFirst(raw.issue.comments?.nodes ?? []) : null;
  }

  /**
   * The ticket's newest 250 comments, whoever wrote them, oldest first, each saying whether
   * the key's own account wrote it. What anyone else wrote is untrusted and steers nothing:
   * how a run stands is read from commentBodies, which holds the account's own comments only.
   */
  async comments(issueId: string): Promise<LinearComment[]> {
    const raw = await this.graphql<{
      issue: {
        comments: {
          nodes: { id?: string | null; body: string | null; createdAt?: string | null; user?: { isMe?: boolean | null } | null }[];
        } | null;
      } | null;
    }>(ALL_COMMENTS_QUERY, { id: issueId });
    const when = (comment: { createdAt?: string | null }) => Date.parse(comment.createdAt ?? "") || 0;
    return (raw.issue?.comments?.nodes ?? [])
      .map((comment, index) => ({ comment, index }))
      .sort((a, b) => when(a.comment) - when(b.comment) || a.index - b.index)
      .map(({ comment }) => ({
        id: comment.id ?? "",
        body: comment.body ?? "",
        createdAt: comment.createdAt ?? "",
        // A comment with no user (an integration's) is not the account's own.
        mine: comment.user?.isMe === true,
      }));
  }

  /**
   * The tickets that block this one, as Linear has them now: each a "blocks" relation whose
   * target is this ticket. Empty when nothing blocks it, and when Linear has no such ticket.
   */
  async blockedBy(issueId: string): Promise<BlockingIssue[]> {
    return (await this.ticketBlocks(issueId))?.blockers ?? [];
  }

  /**
   * The tickets linked to this one: the one it is a part of, those that block it, and those
   * related to it either way, each once. Null when Linear has no such ticket.
   */
  async linkedTickets(issueId: string): Promise<LinkedTickets | null> {
    let raw: {
      issue: {
        parent?: RelatedNode;
        relations: { nodes: { type: string | null; relatedIssue: RelatedNode }[] } | null;
        inverseRelations: { nodes: { type: string | null; issue: RelatedNode }[] } | null;
      } | null;
    };
    try {
      raw = await this.graphql(LINKED_QUERY, { id: issueId });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (!raw.issue) return null;
    const seen = new Set<string>([issueId]);
    const blockedBy: BlockingIssue[] = [];
    const related: BlockingIssue[] = [];
    for (const relation of raw.issue.inverseRelations?.nodes ?? []) {
      const other = relation.issue;
      if (!other || seen.has(other.id)) continue;
      if (relation.type === "blocks") blockedBy.push(blockingOf(other));
      else if (relation.type === "related") related.push(blockingOf(other));
      else continue;
      seen.add(other.id);
    }
    for (const relation of raw.issue.relations?.nodes ?? []) {
      const other = relation.relatedIssue;
      if (!other || seen.has(other.id) || relation.type !== "related") continue;
      seen.add(other.id);
      related.push(blockingOf(other));
    }
    const parent = raw.issue.parent ?? null;
    return { ...(parent ? { parent: blockingOf(parent) } : {}), blockedBy, related };
  }

  /**
   * The ticket's pictures and files: every upload of Linear's that its text shows or links to, and
   * every attachment that is one, in that order (core's ticketFilesOf). With `expiresInSeconds`,
   * their addresses are signed for that long, and open without the key: secrets, for the runner
   * that downloads them only. Without it, Linear's own, which open only with the key. Null when
   * Linear has no such ticket.
   */
  async ticketFiles(issueId: string, expiresInSeconds?: number): Promise<TicketFilesRead | null> {
    let raw: {
      issue: {
        identifier: string;
        description: string | null;
        attachments: { nodes: { title: string | null; url: string | null }[] } | null;
      } | null;
    };
    const signed: Record<string, string> = expiresInSeconds === undefined ? {} : { "public-file-urls-expire-in": String(Math.max(1, Math.round(expiresInSeconds))) };
    try {
      raw = await this.graphql(FILES_QUERY, { id: issueId }, signed);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (!raw.issue) return null;
    return { identifier: raw.issue.identifier, files: ticketFilesOf(raw.issue.description ?? "", raw.issue.attachments?.nodes ?? []) };
  }

  /** The ticket's state, its labels and what blocks it, in one request. Null when Linear has no such ticket. */
  async ticketBlocks(issueId: string): Promise<TicketBlocks | null> {
    let raw: {
      issue: {
        state: { type: string } | null;
        labels: { nodes: { name: string }[] } | null;
        inverseRelations: {
          nodes: {
            type: string | null;
            issue: {
              id: string;
              identifier: string;
              title: string | null;
              url: string;
              team: { key: string } | null;
              state: { type: string } | null;
            } | null;
          }[];
        } | null;
      } | null;
    };
    try {
      raw = await this.graphql(BLOCKED_BY_QUERY, { id: issueId });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (!raw.issue) return null;
    const seen = new Set<string>();
    const blockers: BlockingIssue[] = [];
    for (const relation of raw.issue.inverseRelations?.nodes ?? []) {
      const source = relation.issue;
      if (relation.type !== "blocks" || !source || source.id === issueId || seen.has(source.id)) continue;
      seen.add(source.id);
      blockers.push({
        id: source.id,
        identifier: source.identifier,
        title: source.title ?? "",
        url: source.url,
        teamKey: source.team?.key ?? "",
        stateType: source.state?.type ?? "",
      });
    }
    return {
      stateType: raw.issue.state?.type ?? "",
      labels: (raw.issue.labels?.nodes ?? []).map((label) => label.name),
      blockers,
    };
  }

  async createComment(issueId: string, body: string): Promise<void> {
    const result = await this.graphql<{ commentCreate: { success: boolean } }>(COMMENT_MUTATION, {
      input: { issueId, body },
    });
    if (!result.commentCreate?.success) throw new Error("Linear: the comment was not created");
  }

  /**
   * Posts a note under the id given (a UUID Autopilot made), and answers the id Linear keeps it
   * under. When the post fails, the comment is looked up by that id: found on this ticket, the
   * note got there on a try whose answer was lost. When Linear answered no and has no comment
   * with the id, it may be the id that it would not take: the note is posted once more without
   * one, as notes were before, and Linear's own id for it is answered. Anything else is thrown
   * as it came, as is a refusal of that second post.
   *
   * With `since`, when the note was kept: a post without the id may have got there before, its
   * answer lost, and Linear keeps it under its own id. So before posting without one, the
   * account's own comments on the ticket are looked at: one in the same words, made since, is the
   * note, and its id is answered. When they cannot be read, Linear's no is thrown: whether the note
   * got there is not known.
   */
  async postNote(issueId: string, id: string, body: string, since?: string): Promise<string> {
    try {
      return await this.createNote({ id, issueId, body });
    } catch (error) {
      const there = await this.commentIssue(id).catch(() => undefined);
      if (there === issueId) return id;
      if (there !== null || !refusedByLinear(error)) throw error;
      if (since !== undefined) {
        const posted = await this.ownSince(issueId, body, since).catch(() => undefined);
        if (posted === undefined) throw error;
        if (posted !== null) return posted;
      }
      return await this.createNote({ issueId, body });
    }
  }

  /** The id of the account's own comment on the ticket in these words, made at `since` or after. Null when there is none. */
  private async ownSince(issueId: string, body: string, since: string): Promise<string | null> {
    const from = Date.parse(since);
    // Linear may give the words back with their spacing changed.
    const words = (text: string) => text.replace(/\s+/g, " ").trim();
    const own = (await this.ownComments(issueId)) ?? [];
    return own.find((comment) => words(comment.body) === words(body) && Date.parse(comment.createdAt) >= from)?.id ?? null;
  }

  private async createNote(input: { id?: string; issueId: string; body: string }): Promise<string> {
    const result = await this.graphql<{ commentCreate: { success: boolean; comment: { id: string } | null } | null }>(
      NOTE_MUTATION,
      { input },
    );
    if (!result.commentCreate?.success) throw new Error("Linear: the comment was not created");
    return result.commentCreate.comment?.id ?? input.id ?? "";
  }

  /** The ticket a comment is on, by the comment's id. Null when Linear has no such comment. Throws when Linear cannot be asked. */
  private async commentIssue(id: string): Promise<string | null> {
    let found: { comment: { id: string; issue: { id: string } | null } | null };
    try {
      found = await this.graphql(COMMENT_BY_ID_QUERY, { id });
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    return found.comment?.id === id ? (found.comment.issue?.id ?? "") : null;
  }

  /**
   * Every note on one ticket, oldest first: for a ticket that has more than the board
   * brings along. Past 250 notes the oldest are left out.
   */
  async notes(issueId: string, marker: string): Promise<BoardNote[]> {
    const raw = await this.graphql<{
      issue: {
        comments: { nodes: { id: string; body: string | null; createdAt: string }[] } | null;
      } | null;
    }>(NOTES_QUERY, { id: issueId, marker });
    return oldestFirst(raw.issue?.comments?.nodes ?? []);
  }

  /** The labelled tickets of a team, at most `tickets`, each with its newest `notes` notes. */
  async board(input: {
    teamKey: string;
    label: string;
    marker: string;
    tickets: number;
    notes: number;
  }): Promise<BoardIssue[]> {
    const raw = await this.graphql<{
      issues: {
        nodes: {
          id: string;
          identifier: string;
          title: string;
          url: string;
          updatedAt: string;
          completedAt?: string | null;
          canceledAt?: string | null;
          state: { type: string } | null;
          assignee?: RawAssignee;
          creator?: RawCreator;
          comments: { nodes: { id: string; body: string | null; createdAt: string }[] } | null;
        }[];
      } | null;
    }>(BOARD_QUERY, {
      team: input.teamKey,
      label: input.label,
      marker: input.marker,
      first: input.tickets,
      notes: input.notes,
    });
    return (raw.issues?.nodes ?? []).map((issue) => ({
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      updatedAt: issue.updatedAt,
      stateType: issue.state?.type ?? "",
      overAt: issue.completedAt ?? issue.canceledAt ?? null,
      assignee: assigneeOf(issue.assignee),
      ...(issue.creator !== undefined ? { creator: creatorOf(issue.creator) } : {}),
      notes: oldestFirst(issue.comments?.nodes ?? []),
    }));
  }

  /**
   * One page of the board's tickets (the team's, with the label), newest made first, with only
   * which each is and how it stands, and the cursor of the next page (null: none).
   */
  async labelledTickets(input: { teamKey: string; label: string; first: number; after: string | null }): Promise<{ tickets: LabelledTicket[]; next: string | null }> {
    const raw = await this.graphql<{
      issues: {
        nodes: { identifier: string; completedAt?: string | null; canceledAt?: string | null; state: { type: string } | null }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null } | null;
      } | null;
    }>(LABELLED_QUERY, { team: input.teamKey, label: input.label, first: input.first, after: input.after });
    const tickets = (raw.issues?.nodes ?? []).map((issue) => ({
      identifier: issue.identifier,
      stateType: issue.state?.type ?? "",
      overAt: issue.completedAt ?? issue.canceledAt ?? null,
    }));
    const page = raw.issues?.pageInfo;
    return { tickets, next: page?.hasNextPage && page.endCursor ? page.endCursor : null };
  }

  /**
   * One page of the team's tickets that have Autopilot's notes, changed since `since` (ISO 8601),
   * each with its newest `notes` notes, and the cursor of the next page (null: none).
   */
  async pastTickets(input: { teamKey: string; marker: string; since: string; first: number; notes: number; after: string | null }): Promise<{ issues: BoardIssue[]; next: string | null }> {
    const raw = await this.graphql<{
      issues: {
        nodes: {
          id: string;
          identifier: string;
          title: string;
          url: string;
          updatedAt: string;
          state: { type: string } | null;
          comments: { nodes: { id: string; body: string | null; createdAt: string }[] } | null;
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null } | null;
      } | null;
    }>(PAST_QUERY, { team: input.teamKey, marker: input.marker, since: input.since, first: input.first, notes: input.notes, after: input.after });
    const issues = (raw.issues?.nodes ?? []).map((issue) => ({
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      updatedAt: issue.updatedAt,
      stateType: issue.state?.type ?? "",
      notes: oldestFirst(issue.comments?.nodes ?? []),
    }));
    const page = raw.issues?.pageInfo;
    return { issues, next: page?.hasNextPage && page.endCursor ? page.endCursor : null };
  }

  /** The team's open tickets, at most `first`, and whether there are more. */
  async openIssues(input: { teamKey: string; first: number }): Promise<{
    issues: OpenIssue[];
    more: boolean;
  }> {
    const raw = await this.graphql<{
      issues: {
        nodes: {
          id: string;
          identifier: string;
          title: string;
          description: string | null;
          url: string;
          updatedAt: string;
          priority: number | null;
          state: { name: string | null; type: string | null } | null;
          assignee: { id?: string | null; name: string | null; displayName: string | null } | null;
          labels: { nodes: { name: string | null }[] } | null;
          children: { nodes: { id: string }[] } | null;
        }[];
        pageInfo: { hasNextPage: boolean } | null;
      } | null;
    }>(OPEN_QUERY, { team: input.teamKey, first: input.first });
    return {
      issues: (raw.issues?.nodes ?? []).map((issue) => ({
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description ?? "",
        url: issue.url,
        updatedAt: issue.updatedAt,
        priority: typeof issue.priority === "number" ? issue.priority : 0,
        assignee: issue.assignee?.displayName || issue.assignee?.name || null,
        assignedTo: assigneeOf(issue.assignee),
        stateName: issue.state?.name ?? "",
        stateType: issue.state?.type ?? "",
        labels: (issue.labels?.nodes ?? []).map((label) => label.name ?? "").filter(Boolean),
        children: issue.children?.nodes?.length ?? 0,
      })),
      more: hasMore(raw.issues?.pageInfo),
    };
  }

  /**
   * Puts the label on a ticket: the team's label of that name, or else the workspace's.
   * False when there is no such label. Adding a label the ticket has already is no change.
   */
  async addLabel(issueId: string, teamKey: string, name: string): Promise<boolean> {
    const found = await this.graphql<{
      issueLabels: { nodes: { id: string; name: string; team: { key: string } | null }[] } | null;
    }>(LABEL_QUERY, { name });
    const labels = found.issueLabels?.nodes ?? [];
    const label =
      labels.find((l) => l.team?.key === teamKey) ?? labels.find((l) => l.team === null);
    if (!label) return false;
    const result = await this.graphql<{ issueAddLabel: { success: boolean } }>(
      ADD_LABEL_MUTATION,
      { id: issueId, labelId: label.id },
    );
    if (!result.issueAddLabel?.success) throw new Error("Linear: the label was not added");
    return true;
  }

  /**
   * Whose each of these tickets is, by key: its assignee, or null when nobody is. A key of
   * another team, or one Linear does not have, is left out. Asks for 50 at a time.
   */
  async assignees(teamKey: string, keys: readonly string[]): Promise<Map<string, LinearAssignee | null>> {
    return new Map([...(await this.ticketPeople(teamKey, keys))].map(([key, one]) => [key, one.assignee] as const));
  }

  /**
   * Whose each of these tickets is, by key: its assignee and who created it. A key of another
   * team, or one Linear does not have, is left out. Asks for 50 at a time.
   */
  async ticketPeople(teamKey: string, keys: readonly string[]): Promise<Map<string, TicketPeople>> {
    const prefix = `${teamKey}-`;
    const numbers = [...new Set(keys.filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length))))].filter(
      (number) => Number.isSafeInteger(number) && number > 0,
    );
    const found = new Map<string, TicketPeople>();
    for (let at = 0; at < numbers.length; at += ASSIGNEES_AT_ONCE) {
      const some = numbers.slice(at, at + ASSIGNEES_AT_ONCE);
      const raw = await this.graphql<{ issues: { nodes: { identifier: string; assignee?: RawAssignee; creator?: RawCreator }[] } | null }>(ASSIGNEES_QUERY, {
        team: teamKey,
        numbers: some,
        first: some.length,
      });
      for (const node of raw.issues?.nodes ?? []) found.set(node.identifier, { assignee: assigneeOf(node.assignee), creator: creatorOf(node.creator) });
    }
    return found;
  }

  /** Assigns the ticket to one person, by Linear's id for them. */
  async assign(issueId: string, assigneeId: string): Promise<void> {
    const raw = await this.graphql<{ issueUpdate: { success: boolean } | null }>(ASSIGN_MUTATION, { id: issueId, assignee: assigneeId });
    if (!raw.issueUpdate?.success) throw new Error("Linear: the ticket was not assigned");
  }

  /** Who the API key belongs to. Used by the self-check. */
  async viewer(): Promise<{ id: string; name: string }> {
    const result = await this.graphql<{ viewer: { id: string; name: string } }>(VIEWER_QUERY, {});
    return result.viewer;
  }

  /** The team's active people, by name. Empty when there is no such team. */
  async teamPeople(teamKey: string): Promise<LinearTeamPerson[]> {
    type Member = { id?: unknown; name?: unknown; displayName?: unknown; email?: unknown; avatarUrl?: unknown; active?: unknown };
    const result = await this.graphql<{ teams: { nodes: { members: { nodes: Member[] } }[] } }>(TEAM_PEOPLE_QUERY, { team: teamKey });
    const members = result.teams.nodes[0]?.members.nodes ?? [];
    return members
      .filter((one) => one.active !== false && typeof one.id === "string")
      .map((one) => ({
        id: one.id as string,
        name: typeof one.name === "string" && one.name !== "" ? one.name : typeof one.displayName === "string" ? one.displayName : "",
        email: typeof one.email === "string" && one.email !== "" ? one.email : null,
        avatarUrl: typeof one.avatarUrl === "string" && one.avatarUrl.startsWith("https://") ? one.avatarUrl : null,
        displayName: typeof one.displayName === "string" && one.displayName !== "" && one.displayName !== one.name ? one.displayName : null,
      }))
      .filter((one) => one.name !== "")
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

const hasMore = (page: { hasNextPage: boolean } | null | undefined) =>
  page?.hasNextPage === true;

function oldestFirst(
  notes: readonly { id: string; body: string | null; createdAt: string }[],
): BoardNote[] {
  return notes
    .map((note) => ({ id: note.id, body: note.body ?? "", createdAt: note.createdAt }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

interface RawIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  team: { key: string } | null;
  labels: { nodes: { id: string; name: string }[] } | null;
  state?: { type: string | null } | null;
  children?: { nodes: { id: string }[] | null } | null;
  assignee?: RawAssignee;
  creator?: RawCreator;
}

function toIssue(issue: RawIssue): LinearIssue {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description ?? "",
    url: issue.url,
    teamKey: issue.team?.key ?? "",
    labels: issue.labels?.nodes ?? [],
    ...(issue.state?.type ? { stateType: issue.state.type } : {}),
    ...(issue.children ? { children: issue.children.nodes?.length ?? 0 } : {}),
    ...(issue.assignee !== undefined ? { assignee: assigneeOf(issue.assignee) } : {}),
    ...(issue.creator !== undefined ? { creator: creatorOf(issue.creator) } : {}),
  };
}

/** True when Linear answered and said no. False for a failure that may pass: a timeout, a 5xx, a 429. */
export function refusedByLinear(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status >= 400 && error.status < 500 && error.status !== 429;
  }
  return error instanceof Error && error.message.startsWith("Linear: ");
}

function isNotFound(error: unknown): boolean {
  const text =
    error instanceof HttpError ? error.bodySnippet : error instanceof Error ? error.message : "";
  return /entity not found|not found/i.test(text);
}
