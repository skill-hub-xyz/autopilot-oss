import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/http";
import {
  LINEAR_PAGE,
  LinearWriter,
  createOnce,
  fixedTicketId,
  type LinearTicket,
  type TicketMaking,
} from "../src/linear-write";

/**
 * What the Linear writer sends, and what it makes of the answer. Nothing here reaches Linear:
 * a stand-in for fetch answers each request as Linear's API would.
 */

interface Sent {
  url: string;
  headers: Record<string, string>;
  query: string;
  variables: Record<string, unknown>;
}

function linear(answer: (sent: Sent) => { status?: number; body: unknown }) {
  const sent: Sent[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    const call = { url, headers: (init?.headers ?? {}) as Record<string, string>, ...body };
    sent.push(call);
    const reply = answer(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  return { writer: new LinearWriter("lin_api_key", fetchImpl), sent };
}

/** Every brace closed: a query Linear could parse, as far as that goes. */
const balanced = (query: string) => {
  let depth = 0;
  for (const char of query) {
    if (char === "{" || char === "(") depth++;
    if (char === "}" || char === ")") depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
};

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as Error,
  );

const RAW = {
  id: "issue-uuid-7",
  identifier: "ENG-7",
  title: "Add a refund page",
  description: "Show the refund form.",
  url: "https://linear.app/acme/issue/ENG-7/add-a-refund-page",
  team: { key: "ENG" },
  state: { type: "backlog" },
  labels: { nodes: [{ name: "Bug" }, { name: null }] },
  children: { nodes: [{ id: "c1" }, { id: "c2" }] },
  trashed: null,
  archivedAt: null,
};

describe("the Linear writer", () => {
  it("reads one ticket with what the readiness rules need, with the key as it is", async () => {
    const { writer, sent } = linear(() => ({ body: { data: { issue: RAW } } }));
    expect(await writer.ticket("ENG-7")).toEqual({
      id: "issue-uuid-7",
      identifier: "ENG-7",
      title: "Add a refund page",
      description: "Show the refund form.",
      url: "https://linear.app/acme/issue/ENG-7/add-a-refund-page",
      teamKey: "ENG",
      stateType: "backlog",
      labels: ["Bug"],
      children: 2,
      trashed: false,
      archived: false,
    });
    expect(sent[0]!.url).toBe("https://api.linear.app/graphql");
    expect(sent[0]!.headers.authorization).toBe("lin_api_key");
    expect(sent[0]!.variables).toEqual({ id: "ENG-7" });
    for (const field of ["issue(id: $id)", "trashed archivedAt", "state { type }", "children(first: 50)", "labels(first: 50)"]) {
      expect(sent[0]!.query).toContain(field);
    }
    expect(balanced(sent[0]!.query)).toBe(true);
  });

  it("says when a ticket is in Linear's trash, or archived", async () => {
    const at = "2026-12-01T10:00:00.000Z";
    const trashed = linear(() => ({ body: { data: { issue: { ...RAW, trashed: true, archivedAt: at } } } }));
    expect(await trashed.writer.ticket("ENG-7")).toMatchObject({ trashed: true, archived: true });
    const archived = linear(() => ({ body: { data: { issue: { ...RAW, archivedAt: at } } } }));
    expect(await archived.writer.ticket("ENG-7")).toMatchObject({ trashed: false, archived: true });
  });

  it("answers null for a ticket Linear does not have, however Linear says it", async () => {
    const asError = linear(() => ({ body: { errors: [{ message: "Entity not found: Issue" }] } }));
    expect(await asError.writer.ticket("ENG-9")).toBeNull();
    const asStatus = linear(() => ({ status: 400, body: { errors: [{ message: "Entity not found" }] } }));
    expect(await asStatus.writer.ticket("ENG-9")).toBeNull();
    const asNull = linear(() => ({ body: { data: { issue: null } } }));
    expect(await asNull.writer.ticket("ENG-9")).toBeNull();
    const refused = linear(() => ({ body: { errors: [{ message: "Authentication required" }] } }));
    expect((await failure(refused.writer.ticket("ENG-9"))).message).toBe("Linear: Authentication required");
  });

  it("finds the team by its key, and nothing for a key it cannot see", async () => {
    const { writer, sent } = linear(() => ({
      body: { data: { teams: { nodes: [{ id: "team-uuid", key: "ENG" }] } } },
    }));
    expect(await writer.teamId("ENG")).toBe("team-uuid");
    expect(sent[0]!.variables).toEqual({ key: "ENG" });
    expect(sent[0]!.query).toContain("filter: { key: { eq: $key } }");
    const none = linear(() => ({ body: { data: { teams: { nodes: [] } } } }));
    expect(await none.writer.teamId("ENG")).toBeNull();
  });

  it("takes the team's label before the workspace's, and none of another team's", async () => {
    const nodes = [
      { id: "other", name: "autopilot", team: { key: "OPS" } },
      { id: "workspace", name: "Autopilot", team: null },
      { id: "team", name: "autopilot", team: { key: "ENG" } },
    ];
    const both = linear(() => ({ body: { data: { issueLabels: { nodes } } } }));
    expect(await both.writer.labelId("ENG", "autopilot")).toBe("team");
    expect(both.sent[0]!.variables).toEqual({ name: "autopilot" });
    const workspace = linear(() => ({ body: { data: { issueLabels: { nodes: nodes.slice(0, 2) } } } }));
    expect(await workspace.writer.labelId("ENG", "autopilot")).toBe("workspace");
    const neither = linear(() => ({ body: { data: { issueLabels: { nodes: nodes.slice(0, 1) } } } }));
    expect(await neither.writer.labelId("ENG", "autopilot")).toBeNull();
  });

  it("makes a ticket, a child under a fixed id, and sends nothing it was not given", async () => {
    const made = { id: "new-uuid", identifier: "ENG-8", url: "https://linear.app/acme/issue/ENG-8/x" };
    const { writer, sent } = linear(() => ({ body: { data: { issueCreate: { success: true, issue: made } } } }));
    expect(await writer.create({ teamId: "team-uuid", title: "A feature", description: "Text." })).toEqual(made);
    expect(sent[0]!.variables).toEqual({
      input: { teamId: "team-uuid", title: "A feature", description: "Text." },
    });
    await writer.create({
      id: "5f0c6c1e-3b8a-4d2e-9f00-0123456789ab",
      teamId: "team-uuid",
      title: "[BE] A feature",
      description: "Text.",
      parentId: "parent-uuid",
      labelIds: ["label-uuid"],
    });
    expect(sent[1]!.variables).toEqual({
      input: {
        id: "5f0c6c1e-3b8a-4d2e-9f00-0123456789ab",
        teamId: "team-uuid",
        title: "[BE] A feature",
        description: "Text.",
        parentId: "parent-uuid",
        labelIds: ["label-uuid"],
      },
    });
    expect(sent[1]!.query).toContain("issueCreate(input: $input)");
    expect(balanced(sent[1]!.query)).toBe(true);
  });

  it("fails when Linear says the ticket was not made", async () => {
    const { writer } = linear(() => ({ body: { data: { issueCreate: { success: false, issue: null } } } }));
    const error = await failure(writer.create({ teamId: "t", title: "x", description: "y" }));
    expect(error.message).toBe("Linear: the ticket was not created");
  });

  it("changes a ticket's title and description, and nothing else", async () => {
    const { writer, sent } = linear(() => ({ body: { data: { issueUpdate: { success: true } } } }));
    await writer.update("issue-uuid-7", { title: "New title", description: "New text." });
    expect(sent[0]!.variables).toEqual({
      id: "issue-uuid-7",
      input: { title: "New title", description: "New text." },
    });
    const refused = linear(() => ({ body: { data: { issueUpdate: { success: false } } } }));
    const error = await failure(refused.writer.update("x", { title: "t", description: "d" }));
    expect(error.message).toBe("Linear: the ticket was not changed");
  });

  it("puts a label on a ticket by the label's id", async () => {
    const { writer, sent } = linear(() => ({ body: { data: { issueAddLabel: { success: true } } } }));
    await writer.addLabel("issue-uuid-7", "label-uuid");
    expect(sent[0]!.variables).toEqual({ id: "issue-uuid-7", labelId: "label-uuid" });
    expect(sent[0]!.query).toContain("issueAddLabel(id: $id, labelId: $labelId)");
    const refused = linear(() => ({ body: { data: { issueAddLabel: { success: false } } } }));
    expect((await failure(refused.writer.addLabel("x", "y"))).message).toBe("Linear: the label was not added");
  });

  it("counts the tickets up to one page, says when there are more, and names the key's owner", async () => {
    const nodes = Array.from({ length: 173 }, (_, i) => ({ id: `i${i}` }));
    const { writer, sent } = linear(() => ({
      body: { data: { viewer: { name: "Sample Owner" }, issues: { nodes, pageInfo: { hasNextPage: false } } } },
    }));
    expect(await writer.ticketCount()).toEqual({ used: 173, more: false, viewer: "Sample Owner" });
    expect(sent[0]!.variables).toEqual({ first: LINEAR_PAGE });
    expect(sent[0]!.query).not.toContain("includeArchived");
    expect(balanced(sent[0]!.query)).toBe(true);

    const full = linear(() => ({
      body: {
        data: {
          viewer: { name: " " },
          issues: { nodes: nodes.concat(nodes).slice(0, 250), pageInfo: { hasNextPage: true } },
        },
      },
    }));
    expect(await full.writer.ticketCount()).toEqual({ used: 250, more: true, viewer: null });

    const empty = linear(() => ({ body: { data: { viewer: null, issues: null } } }));
    expect((await failure(empty.writer.ticketCount())).message).toBe("Linear: the tickets could not be counted");
  });
});

describe("a ticket made once, under a fixed id", () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("makes the id from what the ticket is for: a UUID v4, the same every time", () => {
    expect(fixedTicketId("autopilot:pr-checks/web")).toMatch(V4);
    expect(fixedTicketId("autopilot:pr-checks/web")).toBe(fixedTicketId("autopilot:pr-checks/web"));
    expect(fixedTicketId("autopilot:pr-checks/backend")).not.toBe(fixedTicketId("autopilot:pr-checks/web"));
    // The id Runners made before its tickets were made here.
    expect(fixedTicketId("autopilot:pr-checks/web")).toBe("b1952f12-0d7d-4f76-8b40-ccd11db25f97");
  });

  const ID = fixedTicketId("autopilot:test");
  const NEW = { id: ID, teamId: "team-uuid", title: "[FE-web] Run checks", description: "Add checks." };
  const found = (change: Partial<LinearTicket> = {}): LinearTicket => ({
    id: ID,
    identifier: "ENG-77",
    title: NEW.title,
    description: NEW.description,
    url: "https://linear.app/acme/issue/ENG-77",
    teamKey: "ENG",
    stateType: "backlog",
    labels: [],
    children: 0,
    trashed: false,
    archived: false,
    ...change,
  });
  const refused = new Error("Linear: Argument Validation Error: id must be unique");
  /** Linear, as far as making a ticket goes: `has` is the ticket under the id, if any. */
  function making(has: LinearTicket | null | Error, creates: "make" | "refuse") {
    const asked: string[] = [];
    const linear: TicketMaking = {
      ticket: async (id) => {
        asked.push(`ticket ${id}`);
        if (has instanceof Error) throw has;
        return has;
      },
      create: async (ticket) => {
        asked.push(`create ${ticket.id}`);
        if (creates === "refuse") throw refused;
        return { id: ticket.id!, identifier: "ENG-900", url: "https://linear.app/acme/issue/ENG-900" };
      },
    };
    return { linear, asked };
  }

  it("makes it, and reads nothing when Linear makes it", async () => {
    const { linear, asked } = making(null, "make");
    expect(await createOnce(linear, NEW)).toEqual({
      made: true,
      ticket: { id: ID, identifier: "ENG-900", url: "https://linear.app/acme/issue/ENG-900" },
    });
    expect(asked).toEqual([`create ${ID}`]);
  });

  it("answers with the ticket Linear has under the id when it refuses a second, as Linear has it", async () => {
    const closed = found({ stateType: "completed" });
    const { linear, asked } = making(closed, "refuse");
    expect(await createOnce(linear, NEW)).toEqual({ made: false, ticket: closed });
    expect(asked).toEqual([`create ${ID}`, `ticket ${ID}`]);
  });

  it("lets Linear's refusal stand when no ticket is under the id, or it cannot be read", async () => {
    expect(await failure(createOnce(making(null, "refuse").linear, NEW))).toBe(refused);
    expect(await failure(createOnce(making(new Error("Linear answered 503"), "refuse").linear, NEW))).toBe(refused);
    expect(await failure(createOnce(making(found({ id: "another-uuid" }), "refuse").linear, NEW))).toBe(refused);
  });
});
