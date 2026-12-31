import { HttpError, requestJson, type FetchLike } from "@autopilot/connectors/http";

/**
 * What Feature detail reads and writes in Linear beyond what the rest of the function does:
 * one ticket with every comment on it, one comment by its id, its description, taking a label
 * off, and moving a ticket Linear closed back to work.
 *
 * Every comment comes along, whoever wrote it, because the thread shows people's words too.
 * Each is marked with whether this key's own account wrote it: only those can be Autopilot's
 * notes, and only those are ever read as such.
 */

const ENDPOINT = "https://api.linear.app/graphql";

export interface FeatureComment {
  id: string;
  body: string;
  /** ISO 8601 */
  createdAt: string;
  /** Who wrote it. `me`: the account this key belongs to, which is Autopilot's. Null: an integration. */
  user: { name: string; avatarUrl: string | null; me: boolean } | null;
}

export interface FeatureIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  /** ISO 8601 */
  updatedAt: string;
  teamKey: string;
  stateName: string;
  stateType: string;
  labels: { id: string; name: string }[];
  /** As many as Linear gives at once, 250, oldest first. */
  comments: FeatureComment[];
  /** Linear has more comments on it than were read: what the notes say may be incomplete. */
  moreComments: boolean;
}

/** The ticket was cancelled, or marked a duplicate, when it was read just before a move. */
export class TicketClosed extends Error {
  constructor() {
    super("Linear: the ticket is closed");
  }
}

export interface FeatureLinear {
  /** One ticket with its comments, by its key or id. Null when Linear has no such ticket. */
  feature(key: string): Promise<FeatureIssue | null>;
  /**
   * One comment, by its id: the ticket it is on and when it was made. Null when Linear has no
   * such comment. Throws when Linear cannot be asked: not knowing is not "not there". With the
   * ticket's id, Autopilot's own record of its notes and posts answers (own-notes.ts).
   */
  comment(id: string, issueId?: string): Promise<{ issueId: string | null; createdAt: string } | null>;
  /** The kind of state the ticket is in now, such as "started". Null when Linear has no such ticket. */
  stateOf(issueId: string): Promise<string | null>;
  /**
   * The ticket's description as Linear has it now, read just before it is written: Linear has
   * no write-if-unchanged, so this keeps what someone wrote meanwhile. Null when Linear has no
   * such ticket. Throws when Linear cannot be asked: not knowing is not an empty description.
   */
  descriptionOf(issueId: string): Promise<string | null>;
  setDescription(issueId: string, description: string): Promise<void>;
  removeLabel(issueId: string, labelId: string): Promise<void>;
  /**
   * Posts a comment under the id given (a UUID). When Linear refuses it, the comment is looked
   * up by that id: found on this ticket, the same post was sent before and got there, and that
   * counts as done. Otherwise the refusal stands.
   */
  postComment(issueId: string, id: string, body: string): Promise<void>;
  /**
   * Moves a ticket that is Done to its team's first state of the kind "started", in the team's
   * own order: In Progress, not In Review. No state's id is written down here. Linear has no
   * conditional update, so the state is read three times: with the team's states, again just
   * before the move, and with the ticket's history just after it. A ticket that is no longer
   * Done is not moved (null). One cancelled or marked a duplicate before the move throws
   * TicketClosed; so does one cancelled as it moved, and the move over a cancel is undone.
   * Answers the name of the state it moved to; throws when the team has none of the kind, or
   * when Linear does not move the ticket.
   */
  reopen(issueId: string): Promise<string | null>;
}

/** Linear's most comments a page. */
const COMMENT_PAGE = 250;
/** The most pages of comments read for one ticket: 2,000 comments. */
export const COMMENT_PAGES = 8;
/**
 * The most time the ticket and its pages of comments take together. Each request may take 10
 * seconds, and eight of them could outlast the function's minute: past this, the comments read
 * so far are given, and the ticket says it has more. What the page or action does after has the
 * rest of the minute.
 */
export const COMMENT_PAGES_MS = 20_000;
/** The most time one request to Linear takes. */
const REQUEST_MS = 10_000;
const COMMENT_FIELDS = "id body createdAt user { name displayName avatarUrl isMe }";

const FEATURE_QUERY = `query AutopilotFeature($id: String!) {
  issue(id: $id) {
    id identifier title description url updatedAt
    team { key }
    state { name type }
    labels(first: 50) { nodes { id name } }
    comments(first: ${COMMENT_PAGE}) {
      nodes { ${COMMENT_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** The rest of a ticket's comments, a page at a time, after the first page. */
const COMMENTS_QUERY = `query AutopilotFeatureComments($id: String!, $after: String!) {
  issue(id: $id) {
    comments(first: ${COMMENT_PAGE}, after: $after) {
      nodes { ${COMMENT_FIELDS} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const DESCRIBE_MUTATION = `mutation AutopilotDescribe($id: String!, $description: String!) {
  issueUpdate(id: $id, input: { description: $description }) { success }
}`;

const REMOVE_LABEL_MUTATION = `mutation AutopilotRemoveLabel($id: String!, $labelId: String!) {
  issueRemoveLabel(id: $id, labelId: $labelId) { success }
}`;

const POST_MUTATION = `mutation AutopilotPost($id: String!, $issueId: String!, $body: String!) {
  commentCreate(input: { id: $id, issueId: $issueId, body: $body }) { success }
}`;

const POSTED_QUERY = `query AutopilotPosted($id: String!) {
  comment(id: $id) { id createdAt issue { id } }
}`;

const STATES_QUERY = `query AutopilotStates($id: String!) {
  issue(id: $id) { state { type } team { states(first: 100) { nodes { id name type position } } } }
}`;

const STATE_QUERY = `query AutopilotState($id: String!) {
  issue(id: $id) { state { type } }
}`;

const DESCRIPTION_QUERY = `query AutopilotDescription($id: String!) {
  issue(id: $id) { description }
}`;

/** The ticket's state and its newest changes of state, newest first. */
const MOVED_QUERY = `query AutopilotMoved($id: String!) {
  issue(id: $id) {
    state { id type }
    history(first: 20) { nodes { createdAt fromState { id type } toState { id type } } }
  }
}`;

/** The kinds of state a ticket is over in. Linear has a kind of its own for duplicates. */
const CLOSED_KINDS = ["canceled", "duplicate"];

/** Linear's words for an id it has nothing under. */
const NOT_FOUND = /entity not found|not found/i;

const MOVE_MUTATION = `mutation AutopilotMove($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`;

interface RawState {
  id: string;
  name: string | null;
  type: string | null;
  position: number | null;
}

interface RawMove {
  id: string;
  type: string | null;
}

interface RawFeature {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  updatedAt: string;
  team: { key: string } | null;
  state: { name: string | null; type: string | null } | null;
  labels: { nodes: { id: string; name: string }[] } | null;
  comments: {
    nodes: {
      id: string;
      body: string | null;
      createdAt: string;
      user: { name: string | null; displayName: string | null; avatarUrl: string | null; isMe: boolean | null } | null;
    }[];
    pageInfo?: { hasNextPage?: boolean | null; endCursor?: string | null } | null;
  } | null;
}

type RawComments = NonNullable<RawFeature["comments"]>;

export class FeatureLinearClient implements FeatureLinear {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl?: FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  private async graphql<T>(query: string, variables: Record<string, unknown>, timeoutMs = REQUEST_MS): Promise<T> {
    const response = await requestJson<{ data?: T; errors?: { message?: string }[] }>(
      "Linear",
      ENDPOINT,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: this.apiKey },
        body: JSON.stringify({ query, variables }),
      },
      { fetchImpl: this.fetchImpl, timeoutMs },
    );
    if (response.errors?.length) {
      throw new Error(`Linear: ${response.errors.map((e) => e.message ?? "unknown error").join("; ")}`);
    }
    if (!response.data) throw new Error("Linear: empty response");
    return response.data;
  }

  async feature(key: string): Promise<FeatureIssue | null> {
    const until = this.now() + COMMENT_PAGES_MS;
    let raw: { issue: RawFeature | null };
    try {
      raw = await this.graphql<{ issue: RawFeature | null }>(FEATURE_QUERY, { id: key });
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    const issue = raw.issue;
    if (!issue) return null;
    // Every comment, a page at a time: a run's notes and Claude's questions may be in any of
    // them. Past the last page read, or once the time for them is up, the ticket says it has more.
    const nodes = [...(issue.comments?.nodes ?? [])];
    let page: RawComments | null = issue.comments;
    let outOfTime = false;
    for (let read = 1; read < COMMENT_PAGES && page?.pageInfo?.hasNextPage === true && page.pageInfo.endCursor; read++) {
      const left = until - this.now();
      if (left <= 0) {
        outOfTime = true;
        break;
      }
      let next: { issue: { comments: RawComments | null } | null };
      try {
        next = await this.graphql(COMMENTS_QUERY, { id: key, after: page.pageInfo.endCursor }, Math.min(REQUEST_MS, left));
      } catch (error) {
        // Cut short by the time left: what was read is given. Any other failure is Linear's.
        if (this.now() < until) throw error;
        outOfTime = true;
        break;
      }
      page = next.issue?.comments ?? null;
      nodes.push(...(page?.nodes ?? []));
    }
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description ?? "",
      url: issue.url,
      updatedAt: issue.updatedAt,
      teamKey: issue.team?.key ?? "",
      stateName: issue.state?.name ?? "",
      stateType: issue.state?.type ?? "",
      labels: issue.labels?.nodes ?? [],
      comments: nodes
        .map((comment) => ({
          id: comment.id,
          body: comment.body ?? "",
          createdAt: comment.createdAt,
          user: comment.user
            ? {
                name: comment.user.displayName || comment.user.name || "Someone",
                avatarUrl: comment.user.avatarUrl ?? null,
                me: comment.user.isMe === true,
              }
            : null,
        }))
        .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)),
      // Unless Linear says it gave them all, they may not be all.
      moreComments: outOfTime || page?.pageInfo?.hasNextPage !== false,
    };
  }

  async setDescription(issueId: string, description: string): Promise<void> {
    const result = await this.graphql<{ issueUpdate: { success: boolean } | null }>(DESCRIBE_MUTATION, {
      id: issueId,
      description,
    });
    if (!result.issueUpdate?.success) throw new Error("Linear: the description was not changed");
  }

  async removeLabel(issueId: string, labelId: string): Promise<void> {
    const result = await this.graphql<{ issueRemoveLabel: { success: boolean } | null }>(
      REMOVE_LABEL_MUTATION,
      { id: issueId, labelId },
    );
    if (!result.issueRemoveLabel?.success) throw new Error("Linear: the label was not taken off");
  }

  async postComment(issueId: string, id: string, body: string): Promise<void> {
    try {
      const result = await this.graphql<{ commentCreate: { success: boolean } | null }>(POST_MUTATION, {
        id,
        issueId,
        body,
      });
      if (result.commentCreate?.success) return;
      throw new Error("Linear: the comment was not posted");
    } catch (error) {
      // Linear refuses an id it has: this post may have been sent before and got there. Its
      // words for that are not proof: only the comment itself, on this ticket, is.
      if (await this.posted(id, issueId)) return;
      throw error;
    }
  }

  async comment(id: string): Promise<{ issueId: string | null; createdAt: string } | null> {
    let found: { comment: { id: string; createdAt: string; issue: { id: string } | null } | null };
    try {
      found = await this.graphql(POSTED_QUERY, { id });
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    if (found.comment?.id !== id) return null;
    return { issueId: found.comment.issue?.id ?? null, createdAt: found.comment.createdAt };
  }

  async descriptionOf(issueId: string): Promise<string | null> {
    let found: { issue: { description: string | null } | null };
    try {
      found = await this.graphql(DESCRIPTION_QUERY, { id: issueId });
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    return found.issue ? (found.issue.description ?? "") : null;
  }

  async stateOf(issueId: string): Promise<string | null> {
    let found: { issue: { state: { type: string | null } | null } | null };
    try {
      found = await this.graphql(STATE_QUERY, { id: issueId });
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    return found.issue ? (found.issue.state?.type ?? "") : null;
  }

  async reopen(issueId: string): Promise<string | null> {
    const found = await this.graphql<{
      issue: { state: { type: string | null } | null; team: { states: { nodes: RawState[] } | null } | null } | null;
    }>(STATES_QUERY, { id: issueId });
    if (!found.issue) throw new Error("Linear: the ticket was not found");
    const doneStill = (now: string | null) => {
      if (now === null) throw new Error("Linear: the ticket was not found");
      if (CLOSED_KINDS.includes(now)) throw new TicketClosed();
      return now === "completed";
    };
    if (!doneStill(found.issue.state?.type ?? "")) return null;
    const started = (found.issue.team?.states?.nodes ?? [])
      .filter((state) => state.type === "started")
      .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity))[0];
    if (!started) throw new Error("Linear: the team has no state of the kind started");
    // Read again just before the move: nothing else is read between it and the move.
    if (!doneStill(await this.stateOf(issueId))) return null;
    const result = await this.graphql<{ issueUpdate: { success: boolean } | null }>(MOVE_MUTATION, {
      id: issueId,
      stateId: started.id,
    });
    if (!result.issueUpdate?.success) throw new Error("Linear: the ticket was not moved");
    // And just after it: a cancel that came between the read and the move is in the history.
    const after = await this.graphql<{
      issue: {
        state: { id: string; type: string | null } | null;
        history: { nodes: { createdAt: string; fromState: RawMove | null; toState: RawMove | null }[] } | null;
      } | null;
    }>(MOVED_QUERY, { id: issueId });
    const now = after.issue?.state ?? null;
    if (now && CLOSED_KINDS.includes(now.type ?? "")) throw new TicketClosed();
    const moves = [...(after.issue?.history?.nodes ?? [])]
      .filter((each) => each.toState !== null)
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    const mine = moves.find((each) => each.toState?.id === started.id);
    const over = mine?.fromState ?? null;
    if (over && CLOSED_KINDS.includes(over.type ?? "")) {
      // Moved over a cancel: put it back as the person left it, unless it moved on since.
      if (now?.id === started.id) await this.graphql(MOVE_MUTATION, { id: issueId, stateId: over.id });
      throw new TicketClosed();
    }
    return started.name ?? "started";
  }

  private async posted(id: string, issueId: string): Promise<boolean> {
    const found = await this.comment(id).catch(() => null);
    return found !== null && found.issueId === issueId;
  }
}

function notFound(error: unknown): boolean {
  const said = error instanceof HttpError ? error.bodySnippet : error instanceof Error ? error.message : "";
  return NOT_FOUND.test(said);
}
