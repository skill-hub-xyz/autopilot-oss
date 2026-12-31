import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand } from "@aws-sdk/client-ecs";
import { InvokeCommand } from "@aws-sdk/client-lambda";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import {
  invokeAsync,
  LaunchConflict,
  loadSecretJson,
  UNREADABLE,
  WorkerLauncher,
} from "../src/aws";
import {
  GitHubApp,
  GitHubRepo,
  accountIdOf,
  appJwt,
  botIdentity,
  identifyPerson,
  normalisePem,
} from "../src/github";
import { HttpError, requestJson, requestText, type FetchLike } from "../src/http";
import { LinearClient } from "../src/linear";
import { ObjectStore } from "../src/s3";

/**
 * What each connector sends, and what it makes of the answer. Nothing here reaches a real
 * service: the first real run is what proves the services agree. These tests fix the part
 * that can be fixed beforehand, so a later edit cannot change a request without notice.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
}

function fakeFetch(answer: (call: Call) => Reply) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" && init.body ? readBody(init.body) : undefined,
    };
    calls.push(call);
    const reply = answer(call);
    const text = reply.text ?? (reply.body === undefined ? "" : JSON.stringify(reply.body));
    return new Response(text, { status: reply.status ?? 200 });
  };
  return { fetchImpl, calls };
}

/** A JSON body as its value. Any other body, such as a form, as the text that was sent. */
function readBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error as Error & { status?: number; bodySnippet?: string },
  );

// --- HTTP -----------------------------------------------------------------------------

describe("a request to an outside service", () => {
  it("returns the parsed answer", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { ok: true } }));
    const answer = await requestJson("Svc", "https://example.com/x", { method: "GET" }, { fetchImpl });
    expect(answer).toEqual({ ok: true });
    expect(calls[0]!.url).toBe("https://example.com/x");
  });

  it("always has a time limit", async () => {
    let signal: AbortSignal | null | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      signal = init?.signal;
      return new Response("{}");
    };
    await requestJson("Svc", "https://example.com", { method: "GET" }, { fetchImpl });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("turns a refusal into an error with the status and a short piece of the answer", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      status: 422,
      text: `{"message":\n   "Validation   Failed"}${"x".repeat(1000)}`,
    }));
    const error = await failure(
      requestJson("GitHub", "https://example.com", { method: "POST", body: '{"sent":"my-secret"}' }, { fetchImpl }),
    );
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(422);
    expect(error.bodySnippet).toHaveLength(300);
    expect(error.message).toContain('GitHub answered 422: {"message": "Validation Failed"}');
    // What was sent is never repeated in an error.
    expect(error.message).not.toContain("my-secret");
  });

  it("hands back an answer that is not JSON as the text it is", async () => {
    const plain = fakeFetch(() => ({ text: "diff --git a/x b/x\n" }));
    expect(
      await requestText("Svc", "https://example.com", { method: "GET" }, { fetchImpl: plain.fetchImpl }),
    ).toBe("diff --git a/x b/x\n");
    const refused = fakeFetch(() => ({ status: 406, text: "too large" }));
    const error = await failure(
      requestText("Svc", "https://example.com", { method: "GET" }, { fetchImpl: refused.fetchImpl }),
    );
    expect(error.message).toBe("Svc answered 406: too large");
  });

  it("accepts an empty answer, and refuses one that is not JSON without repeating it", async () => {
    const empty = fakeFetch(() => ({ text: "" }));
    expect(
      await requestJson("Svc", "https://example.com", { method: "GET" }, { fetchImpl: empty.fetchImpl }),
    ).toBeUndefined();
    const html = fakeFetch(() => ({ text: "<html>a login page</html>" }));
    const error = await failure(
      requestJson("Svc", "https://example.com", { method: "GET" }, { fetchImpl: html.fetchImpl }),
    );
    expect(error.message).toBe("Svc answered 200: response was not JSON");
  });
});

// --- Linear ---------------------------------------------------------------------------

const RAW_ISSUE = {
  id: "issue-uuid-1",
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  description: null,
  url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  team: { key: "ENG" },
  labels: { nodes: [{ id: "label-1", name: "autopilot" }] },
};

const ISSUE = {
  id: "issue-uuid-1",
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  description: "",
  url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  teamKey: "ENG",
  labels: [{ id: "label-1", name: "autopilot" }],
};

const sentTo = (call: Call) => call.body as { query: string; variables: Record<string, unknown> };

/** Not a GraphQL parser. It catches the slip an edit most often makes: a lost bracket. */
function balanced(query: string): boolean {
  const count = (char: string) => query.split(char).length - 1;
  return count("{") === count("}") && count("(") === count(")");
}

describe("Linear", () => {
  it("sends the key as it is, without Bearer, and reads a ticket", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { issue: RAW_ISSUE } } }));
    expect(await new LinearClient("lin_api_key", fetchImpl).getIssue("issue-uuid-1")).toEqual(ISSUE);

    const call = calls[0]!;
    expect(call.url).toBe("https://api.linear.app/graphql");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe("lin_api_key");
    expect(call.headers["content-type"]).toBe("application/json");
    const { query, variables } = sentTo(call);
    expect(variables).toEqual({ id: "issue-uuid-1" });
    expect(query).toContain("($id: String!)");
    expect(query).toContain("issue(id: $id)");
    for (const field of ["identifier", "title", "description", "url", "team { key }", "labels { nodes { id name } }"]) {
      expect(query).toContain(field);
    }
    expect(balanced(query)).toBe(true);
  });

  it("fills in what a ticket may lack", async () => {
    const bare = { ...RAW_ISSUE, team: null, labels: null, description: "Do this." };
    const { fetchImpl } = fakeFetch(() => ({ body: { data: { issue: bare } } }));
    expect(await new LinearClient("k", fetchImpl).getIssue("x")).toEqual({
      ...ISSUE,
      description: "Do this.",
      teamKey: "",
      labels: [],
    });
  });

  it("answers null for a ticket Linear does not have, however Linear says it", async () => {
    const asErrors = fakeFetch(() => ({
      body: { errors: [{ message: "Entity not found: Issue" }] },
    }));
    expect(await new LinearClient("k", asErrors.fetchImpl).getIssue("gone")).toBeNull();
    const asStatus = fakeFetch(() => ({
      status: 400,
      body: { errors: [{ message: "Entity not found: Issue" }] },
    }));
    expect(await new LinearClient("k", asStatus.fetchImpl).getIssue("gone")).toBeNull();
    const asNull = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", asNull.fetchImpl).getIssue("gone")).toBeNull();
  });

  it("reads the tickets that block a ticket from the relations whose target it is, and only blocks", async () => {
    const source = (id: string, identifier: string, state: string) => ({
      id,
      identifier,
      title: `Title of ${identifier}`,
      url: `https://linear.app/acme/issue/${identifier}/x`,
      team: { key: "ENG" },
      state: { type: state },
    });
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issue: {
            inverseRelations: {
              nodes: [
                // ENG-633 blocks this ticket: the relation's source is the blocker.
                { type: "blocks", issue: source("b-633", "ENG-633", "started") },
                // A duplicate, a related ticket and a similar one block nothing.
                { type: "duplicate", issue: source("b-1", "ENG-1", "started") },
                { type: "related", issue: source("b-2", "ENG-2", "started") },
                { type: "similar", issue: source("b-3", "ENG-3", "started") },
                // The same blocker twice is one.
                { type: "blocks", issue: source("b-633", "ENG-633", "started") },
                { type: "blocks", issue: { ...source("b-700", "OPS-700", "canceled"), team: null, title: null } },
                { type: "blocks", issue: null },
              ],
            },
          },
        },
      },
    }));
    expect(await new LinearClient("k", fetchImpl).blockedBy("issue-uuid-1")).toEqual([
      {
        id: "b-633",
        identifier: "ENG-633",
        title: "Title of ENG-633",
        url: "https://linear.app/acme/issue/ENG-633/x",
        teamKey: "ENG",
        stateType: "started",
      },
      { id: "b-700", identifier: "OPS-700", title: "", url: "https://linear.app/acme/issue/OPS-700/x", teamKey: "", stateType: "canceled" },
    ]);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "issue-uuid-1" });
    // Not `relations`: those are the tickets this one blocks.
    expect(query).toContain("inverseRelations(first: 50)");
    expect(query).not.toMatch(/[^e]relations\(/);
    expect(query).toContain("type issue { id identifier title url team { key } state { type } }");
    // The ticket's own state and labels come in the same request, for a held ticket's look.
    expect(query).toContain("labels { nodes { name } }");
    expect(balanced(query)).toBe(true);
  });

  it("gives a ticket's state, labels and blockers in one request", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issue: {
            state: { type: "started" },
            labels: { nodes: [{ name: "Autopilot" }, { name: "Bug" }] },
            inverseRelations: { nodes: [{ type: "related", issue: null }] },
          },
        },
      },
    }));
    expect(await new LinearClient("k", fetchImpl).ticketBlocks("x")).toEqual({ stateType: "started", labels: ["Autopilot", "Bug"], blockers: [] });
    expect(calls).toHaveLength(1);
    const none = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", none.fetchImpl).ticketBlocks("gone")).toBeNull();
  });

  it("gives the tickets linked to one: what blocks it, and what is related to it either way, each once", async () => {
    const source = (id: string, identifier: string, state: string) => ({
      id,
      identifier,
      title: `Title of ${identifier}`,
      url: `https://linear.app/acme/issue/${identifier}/x`,
      team: { key: "ENG" },
      state: { type: state },
    });
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issue: {
            parent: source("b-2", "ENG-2", "started"),
            relations: {
              nodes: [
                // This ticket blocks ENG-5: not one it needs.
                { type: "blocks", relatedIssue: source("b-5", "ENG-5", "started") },
                { type: "related", relatedIssue: source("b-6", "ENG-6", "completed") },
                { type: "related", relatedIssue: source("b-633", "ENG-633", "started") },
              ],
            },
            inverseRelations: {
              nodes: [
                { type: "blocks", issue: source("b-633", "ENG-633", "started") },
                { type: "related", issue: source("b-7", "ENG-7", "backlog") },
                { type: "duplicate", issue: source("b-8", "ENG-8", "started") },
                { type: "related", issue: null },
              ],
            },
          },
        },
      },
    }));
    const linked = await new LinearClient("k", fetchImpl).linkedTickets("issue-uuid-1");
    expect(linked?.parent?.identifier).toBe("ENG-2");
    expect(linked?.blockedBy.map((one) => one.identifier)).toEqual(["ENG-633"]);
    expect(linked?.related.map((one) => one.identifier)).toEqual(["ENG-7", "ENG-6"]);
    const { query } = sentTo(calls[0]!);
    expect(query).toContain("parent { id identifier title url team { key } state { type } }");
    expect(query).toContain("relations(first: 50)");
    expect(query).toContain("inverseRelations(first: 50)");
    expect(balanced(query)).toBe(true);
    const none = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", none.fetchImpl).linkedTickets("gone")).toBeNull();
    const down = fakeFetch(() => ({ status: 503, text: "upstream down" }));
    expect((await failure(new LinearClient("k", down.fetchImpl).linkedTickets("x"))).status).toBe(503);
  });

  it("reads a ticket's pictures and files with their addresses signed, from its text and its attachments, and nothing else", async () => {
    const signed = (id: string) => `https://uploads.linear.app/org-1/${id}/${id}?signature=sig-${id}`;
    const description = [
      "The new home screen, as designed:",
      `![Home screen.png](${signed("a1")})`,
      `![](${signed("a2")} "the dark one")`,
      `The whole design is in [design-concept.zip](${signed("a3")}), and the [spec on Figma](https://www.figma.com/design/abc/Spec).`,
      `See also <${signed("a4")}> and the same picture again: ![again](${signed("a1")}).`,
      "The parent is ENG-12, its pull request https://github.com/acme/web/pull/31.",
      "An upload over http is no upload: ![old](http://uploads.linear.app/org-1/x/x).",
    ].join("\n");
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issue: {
            identifier: "ENG-42",
            description,
            attachments: {
              nodes: [
                { title: "flows.pdf", url: signed("b1") },
                { title: "acme/web#31", url: "https://github.com/acme/web/pull/31" },
                { title: "Sentry issue", url: "https://sentry.io/issues/1" },
                { title: "  Wireframe.PNG ", url: signed("b2") },
              ],
            },
          },
        },
      },
    }));
    const read = await new LinearClient("k", fetchImpl).ticketFiles("ENG-42", 600);
    // The header asks Linear for addresses that open without the key, for ten minutes.
    expect(calls[0]!.headers["public-file-urls-expire-in"]).toBe("600");
    expect(calls[0]!.headers.authorization).toBe("k");
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "ENG-42" });
    expect(query).toContain("attachments(first: 50) { nodes { title url } }");
    expect(balanced(query)).toBe(true);
    expect(read).toEqual({
      identifier: "ENG-42",
      files: [
        { name: "Home screen.png", kind: "picture", from: "text", url: signed("a1") },
        { name: "a2", kind: "picture", from: "text", url: signed("a2") },
        { name: "design-concept.zip", kind: "file", from: "text", url: signed("a3") },
        { name: "a4", kind: "file", from: "text", url: signed("a4") },
        { name: "flows.pdf", kind: "file", from: "attachment", url: signed("b1") },
        { name: "Wireframe.PNG", kind: "picture", from: "attachment", url: signed("b2") },
      ],
    });
    // Unsigned, without the header: Linear's own addresses, for a card that names the files.
    const plain = fakeFetch(() => ({ body: { data: { issue: { identifier: "ENG-42", description: "", attachments: { nodes: [] } } } } }));
    expect(await new LinearClient("k", plain.fetchImpl).ticketFiles("ENG-42")).toEqual({ identifier: "ENG-42", files: [] });
    expect(plain.calls[0]!.headers).not.toHaveProperty("public-file-urls-expire-in");
    const gone = fakeFetch(() => ({ body: { errors: [{ message: "Entity not found: Issue" }] } }));
    expect(await new LinearClient("k", gone.fetchImpl).ticketFiles("gone", 600)).toBeNull();
    const down = fakeFetch(() => ({ status: 503, text: "upstream down" }));
    expect((await failure(new LinearClient("k", down.fetchImpl).ticketFiles("x", 600))).status).toBe(503);
  });

  it("answers that nothing blocks a ticket Linear does not have", async () => {
    const gone = fakeFetch(() => ({ body: { errors: [{ message: "Entity not found: Issue" }] } }));
    expect(await new LinearClient("k", gone.fetchImpl).blockedBy("gone")).toEqual([]);
    const none = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", none.fetchImpl).blockedBy("gone")).toEqual([]);
    const down = fakeFetch(() => ({ status: 503, text: "upstream down" }));
    expect((await failure(new LinearClient("k", down.fetchImpl).blockedBy("x"))).status).toBe(503);
  });

  it("passes on every other failure", async () => {
    const errors = fakeFetch(() => ({
      body: { errors: [{ message: "Authentication required" }, {}] },
    }));
    expect((await failure(new LinearClient("k", errors.fetchImpl).getIssue("x"))).message).toBe(
      "Linear: Authentication required; unknown error",
    );
    const down = fakeFetch(() => ({ status: 503, text: "upstream down" }));
    expect((await failure(new LinearClient("k", down.fetchImpl).getIssue("x"))).status).toBe(503);
    const empty = fakeFetch(() => ({ body: {} }));
    expect((await failure(new LinearClient("k", empty.fetchImpl).viewer())).message).toBe(
      "Linear: empty response",
    );
  });

  it("reads one ticket of a team for the self-check", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { issues: { nodes: [RAW_ISSUE] } } },
    }));
    expect(await new LinearClient("k", fetchImpl).sampleIssue("ENG")).toEqual(ISSUE);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ team: "ENG" });
    expect(query).toContain("($team: String!)");
    expect(query).toContain("issues(first: 1, filter: { team: { key: { eq: $team } } })");
    expect(balanced(query)).toBe(true);

    const none = fakeFetch(() => ({ body: { data: { issues: { nodes: [] } } } }));
    expect(await new LinearClient("k", none.fetchImpl).sampleIssue("ENG")).toBeNull();
  });

  it("reads the labelled tickets, with the notes that the key's own account wrote", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issues: {
            nodes: [
              {
                id: "issue-uuid-1",
                identifier: "ENG-42",
                title: "[FE-web] Replace manifest placeholders",
                url: "https://linear.app/acme/issue/ENG-42/x",
                updatedAt: "2026-12-04T19:00:04.627Z",
                completedAt: "2026-12-04T19:00:00.000Z",
                state: { type: "completed" },
                assignee: { id: "lin-sam", name: "Sam Lee", displayName: "sam" },
                comments: {
                  nodes: [
                    { id: "c2", body: "second", createdAt: "2026-12-04T18:29:15.987Z" },
                    { id: "c1", body: "first", createdAt: "2026-12-04T18:25:17.283Z" },
                    { id: "c3", body: null, createdAt: "2026-12-04T18:30:00.000Z" },
                  ],
                },
              },
              // What a ticket may lack.
              {
                id: "issue-uuid-2",
                identifier: "ENG-43",
                title: "No state, no comments",
                url: "https://linear.app/acme/issue/ENG-43/y",
                updatedAt: "2026-12-04T10:00:00.000Z",
                state: null,
                comments: null,
              },
            ],
          },
        },
      },
    }));
    const board = await new LinearClient("lin_api_key", fetchImpl).board({
      teamKey: "ENG",
      label: "autopilot",
      marker: "**Autopilot**",
      tickets: 40,
      notes: 10,
    });
    expect(board).toEqual([
      {
        id: "issue-uuid-1",
        identifier: "ENG-42",
        title: "[FE-web] Replace manifest placeholders",
        url: "https://linear.app/acme/issue/ENG-42/x",
        updatedAt: "2026-12-04T19:00:04.627Z",
        stateType: "completed",
        overAt: "2026-12-04T19:00:00.000Z",
        // Whose it is: by Linear's id, and the name a person reads.
        assignee: { id: "lin-sam", name: "Sam Lee" },
        // Oldest first, whatever order Linear sends.
        notes: [
          { id: "c1", body: "first", createdAt: "2026-12-04T18:25:17.283Z" },
          { id: "c2", body: "second", createdAt: "2026-12-04T18:29:15.987Z" },
          { id: "c3", body: "", createdAt: "2026-12-04T18:30:00.000Z" },
        ],
      },
      {
        id: "issue-uuid-2",
        identifier: "ENG-43",
        title: "No state, no comments",
        url: "https://linear.app/acme/issue/ENG-43/y",
        updatedAt: "2026-12-04T10:00:00.000Z",
        stateType: "",
        overAt: null,
        assignee: null,
        notes: [],
      },
    ]);

    expect(calls[0]!.headers.authorization).toBe("lin_api_key");
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({
      team: "ENG",
      label: "autopilot",
      marker: "**Autopilot**",
      first: 40,
      notes: 10,
    });
    expect(query).toContain("labels: { name: { eqIgnoreCase: $label } }");
    // Anyone can write the marker. Linear is asked for the comments of the key's own
    // account only. That is the account Autopilot comments as, so it is also its owner's.
    expect(query).toContain("user: { isMe: { eq: true } }");
    expect(query).toContain("body: { startsWith: $marker }");
    // Linear lists comments newest first. `first` is the newest notes; `last` would be the
    // oldest, and Home would stop following a ticket once it had more notes than that.
    expect(query).toContain("comments(first: $notes, filter:");
    expect(query).not.toContain("last:");
    expect(balanced(query)).toBe(true);

    const none = fakeFetch(() => ({ body: { data: { issues: null } } }));
    expect(
      await new LinearClient("k", none.fetchImpl).board({
        teamKey: "ENG",
        label: "autopilot",
        marker: "**Autopilot**",
        tickets: 40,
        notes: 10,
      }),
    ).toEqual([]);
  });

  it("lists the board's tickets lightly, a page at a time, by the board's own filter", async () => {
    const pages = [
      {
        nodes: [
          { identifier: "ENG-42", completedAt: "2026-12-04T19:00:00.000Z", canceledAt: null, state: { type: "completed" } },
          { identifier: "ENG-41", canceledAt: "2026-12-03T10:00:00.000Z", state: { type: "canceled" } },
          { identifier: "ENG-40", state: null },
        ],
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
      },
      { nodes: [{ identifier: "ENG-39", completedAt: null, canceledAt: null, state: { type: "started" } }], pageInfo: { hasNextPage: false, endCursor: "cursor-2" } },
    ];
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { issues: pages[calls.length - 1] } } }));
    const client = new LinearClient("lin_api_key", fetchImpl);
    const first = await client.labelledTickets({ teamKey: "ENG", label: "autopilot", first: 250, after: null });
    expect(first).toEqual({
      tickets: [
        { identifier: "ENG-42", stateType: "completed", overAt: "2026-12-04T19:00:00.000Z" },
        { identifier: "ENG-41", stateType: "canceled", overAt: "2026-12-03T10:00:00.000Z" },
        { identifier: "ENG-40", stateType: "", overAt: null },
      ],
      next: "cursor-1",
    });
    expect(await client.labelledTickets({ teamKey: "ENG", label: "autopilot", first: 250, after: "cursor-1" })).toEqual({
      tickets: [{ identifier: "ENG-39", stateType: "started", overAt: null }],
      next: null,
    });
    const asked = sentTo(calls[1]!);
    expect(asked.variables).toEqual({ team: "ENG", label: "autopilot", first: 250, after: "cursor-1" });
    expect(balanced(asked.query)).toBe(true);
    // The very filter the board goes by, so the two cannot drift apart.
    await client.board({ teamKey: "ENG", label: "autopilot", marker: "**Autopilot**", tickets: 40, notes: 10 }).catch(() => undefined);
    const filterOf = (query: string) => /filter: (\{ team: .*? \} \})\n/.exec(query)?.[1];
    expect(filterOf(asked.query)).toBe("{ team: { key: { eq: $team } }, labels: { name: { eqIgnoreCase: $label } } }");
    expect(filterOf(asked.query)).toBe(filterOf(sentTo(calls[2]!).query));
    // In the order they were made, which no change to a ticket moves: none slips between two pages.
    expect(asked.query).toContain("orderBy: createdAt");
    expect(sentTo(calls[2]!).query).toContain("orderBy: updatedAt");
    // Only which each ticket is and how it stands: no notes, no people.
    expect(asked.query).not.toContain("comments");
    expect(asked.query).not.toContain("assignee");
  });

  it("reads every note of one ticket, oldest first", async () => {
    const nodes = [
      { id: "c3", body: "third", createdAt: "2026-12-04T18:30:00.000Z" },
      { id: "c1", body: "first", createdAt: "2026-12-04T18:25:17.283Z" },
      { id: "c2", body: null, createdAt: "2026-12-04T18:29:15.987Z" },
    ];
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { issue: { comments: { nodes } } } },
    }));
    expect(await new LinearClient("k", fetchImpl).notes("issue-uuid-1", "**Autopilot**")).toEqual([
      { id: "c1", body: "first", createdAt: "2026-12-04T18:25:17.283Z" },
      { id: "c2", body: "", createdAt: "2026-12-04T18:29:15.987Z" },
      { id: "c3", body: "third", createdAt: "2026-12-04T18:30:00.000Z" },
    ]);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "issue-uuid-1", marker: "**Autopilot**" });
    // The newest 250, and only what the key's own account wrote.
    expect(query).toContain(
      "comments(first: 250, filter: { user: { isMe: { eq: true } }, body: { startsWith: $marker } })",
    );
    expect(balanced(query)).toBe(true);

    const gone = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", gone.fetchImpl).notes("x", "**Autopilot**")).toEqual([]);
  });

  it("reads the text of a ticket's comments", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: { issue: { comments: { nodes: [{ body: "Run abc started." }, { body: null }] } } },
      },
    }));
    expect(await new LinearClient("k", fetchImpl).commentBodies("issue-uuid-1")).toEqual([
      "Run abc started.",
      "",
    ]);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "issue-uuid-1" });
    // Only what the key's own account wrote: those comments steer Autopilot.
    expect(query).toContain(
      "comments(first: 250, filter: { user: { isMe: { eq: true } } }) { nodes { body createdAt } }",
    );
    expect(balanced(query)).toBe(true);

    const gone = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", gone.fetchImpl).commentBodies("x")).toEqual([]);
  });

  it("reads everyone's comments on a ticket, oldest first, each saying whether the key's account wrote it", async () => {
    const nodes = [
      { id: "c-2", body: "A person asks for blue.", createdAt: "2026-12-04T18:29:15.987Z", user: { isMe: false } },
      { id: "c-1", body: "**Autopilot** opened a pull request: x", createdAt: "2026-12-04T18:25:17.283Z", user: { isMe: true } },
      { id: "c-3", body: null, createdAt: "2026-12-04T18:30:00.000Z", user: null },
    ];
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { issue: { comments: { nodes } } } } }));
    expect(await new LinearClient("k", fetchImpl).comments("issue-uuid-1")).toEqual([
      { id: "c-1", body: "**Autopilot** opened a pull request: x", createdAt: "2026-12-04T18:25:17.283Z", mine: true },
      { id: "c-2", body: "A person asks for blue.", createdAt: "2026-12-04T18:29:15.987Z", mine: false },
      // An integration's comment has no user: it is not the account's own.
      { id: "c-3", body: "", createdAt: "2026-12-04T18:30:00.000Z", mine: false },
    ]);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "issue-uuid-1" });
    // The newest 250, whoever wrote them.
    // With their ids: Autopilot's own record names its notes by them.
    expect(query).toContain("comments(first: 250) { nodes { id body createdAt user { isMe } } }");
    expect(query).not.toContain("filter");
    expect(balanced(query)).toBe(true);

    const gone = fakeFetch(() => ({ body: { data: { issue: null } } }));
    expect(await new LinearClient("k", gone.fetchImpl).comments("x")).toEqual([]);
  });

  it("hands the comments over oldest first, whatever order Linear gives", async () => {
    const nodes = [
      { body: "third", createdAt: "2026-12-04T18:29:15.987Z" },
      { body: "first", createdAt: "2026-12-04T18:25:17.283Z" },
      { body: "second", createdAt: "2026-12-04T18:25:17.300Z" },
    ];
    const { fetchImpl } = fakeFetch(() => ({ body: { data: { issue: { comments: { nodes } } } } }));
    expect(await new LinearClient("k", fetchImpl).commentBodies("issue-uuid-1")).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("writes a comment, and says so when Linear did not take it", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { commentCreate: { success: true } } },
    }));
    await new LinearClient("k", fetchImpl).createComment("issue-uuid-1", "**Autopilot** started.");
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ input: { issueId: "issue-uuid-1", body: "**Autopilot** started." } });
    expect(query).toContain("($input: CommentCreateInput!)");
    expect(query).toContain("commentCreate(input: $input) { success }");
    expect(balanced(query)).toBe(true);

    const refused = fakeFetch(() => ({ body: { data: { commentCreate: { success: false } } } }));
    expect(
      (await failure(new LinearClient("k", refused.fetchImpl).createComment("i", "b"))).message,
    ).toBe("Linear: the comment was not created");
  });

  it("posts a note under the id Autopilot gives it, and answers that id", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { commentCreate: { success: true, comment: { id: "note-id-1" } } } },
    }));
    expect(await new LinearClient("k", fetchImpl).postNote("issue-uuid-1", "note-id-1", "**Autopilot** started.")).toBe("note-id-1");
    expect(calls).toHaveLength(1);
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ input: { id: "note-id-1", issueId: "issue-uuid-1", body: "**Autopilot** started." } });
    expect(query).toContain("commentCreate(input: $input) { success comment { id } }");
    expect(balanced(query)).toBe(true);
  });

  it("counts a note as posted when Linear refuses its id because it has it on that ticket", async () => {
    const { fetchImpl, calls } = fakeFetch((call) =>
      sentTo(call).query.includes("commentCreate")
        ? { body: { errors: [{ message: "Entity already exists" }] } }
        : { body: { data: { comment: { id: "note-id-1", issue: { id: "issue-uuid-1" } } } } },
    );
    expect(await new LinearClient("k", fetchImpl).postNote("issue-uuid-1", "note-id-1", "b")).toBe("note-id-1");
    // Asked once, then looked up: never posted twice.
    expect(calls.map((call) => sentTo(call).query.includes("commentCreate"))).toEqual([true, false]);
    expect(sentTo(calls[1]!).variables).toEqual({ id: "note-id-1" });
  });

  it("posts a note without an id when Linear will not take the id, and answers Linear's own", async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      const { query, variables } = sentTo(call);
      if (!query.includes("commentCreate")) return { body: { errors: [{ message: "Entity not found: Comment" }] } };
      return "id" in (variables as { input: object }).input
        ? { status: 400, body: { errors: [{ message: "Argument Validation Error" }] } }
        : { body: { data: { commentCreate: { success: true, comment: { id: "linears-own" } } } } };
    });
    expect(await new LinearClient("k", fetchImpl).postNote("issue-uuid-1", "note-id-1", "b")).toBe("linears-own");
    expect(calls).toHaveLength(3);
    expect(sentTo(calls[2]!).variables).toEqual({ input: { issueId: "issue-uuid-1", body: "b" } });
  });

  it("takes the account's own comment of the same words, made since the note was kept, as the note when Linear will not take its id", async () => {
    // A post without the id got there before, and its answer was lost: Linear has it under its own id.
    const since = "2027-01-15T08:00:00.000Z";
    const linear = (own: { id: string; body: string; createdAt: string }[]) =>
      fakeFetch((call) => {
        const { query, variables } = sentTo(call);
        if (query.includes("AutopilotCommentById")) return { body: { errors: [{ message: "Entity not found: Comment" }] } };
        if (query.includes("AutopilotOwnComments")) return { body: { data: { issue: { comments: { nodes: own } } } } };
        return "id" in (variables as { input: object }).input
          ? { status: 400, body: { errors: [{ message: "Argument Validation Error" }] } }
          : { body: { data: { commentCreate: { success: true, comment: { id: "linears-second" } } } } };
      });
    const posted = linear([
      { id: "older-alike", body: "b", createdAt: "2027-01-15T07:59:59.000Z" },
      { id: "linears-first", body: "b", createdAt: "2027-01-15T08:00:01.000Z" },
      { id: "other-words", body: "c", createdAt: "2027-01-15T08:00:02.000Z" },
    ]);
    expect(await new LinearClient("k", posted.fetchImpl).postNote("issue-uuid-1", "note-id-1", "b", since)).toBe("linears-first");
    // Asked once with the id, looked up by it, then among the account's own: never posted twice.
    expect(posted.calls.map((call) => sentTo(call).query.includes("commentCreate"))).toEqual([true, false, false]);
    expect(sentTo(posted.calls[2]!).variables).toEqual({ id: "issue-uuid-1" });

    // Only one of the same words from before the note was kept: it is another note's, and this one is posted.
    const before = linear([{ id: "older-alike", body: "b", createdAt: "2027-01-15T07:59:59.000Z" }]);
    expect(await new LinearClient("k", before.fetchImpl).postNote("issue-uuid-1", "note-id-1", "b", since)).toBe("linears-second");
    expect(before.calls).toHaveLength(4);
    expect(sentTo(before.calls[3]!).variables).toEqual({ input: { issueId: "issue-uuid-1", body: "b" } });

    // The account's own comments cannot be read: it is not known whether it got there, and Linear's no stands.
    const unread = fakeFetch((call) => {
      const { query, variables } = sentTo(call);
      if (query.includes("AutopilotCommentById")) return { body: { errors: [{ message: "Entity not found: Comment" }] } };
      if (query.includes("AutopilotOwnComments")) return { status: 500, text: "down" };
      return "id" in (variables as { input: object }).input
        ? { status: 400, body: { errors: [{ message: "Argument Validation Error" }] } }
        : { body: { data: { commentCreate: { success: true, comment: { id: "linears-second" } } } } };
    });
    const error = await failure(new LinearClient("k", unread.fetchImpl).postNote("issue-uuid-1", "note-id-1", "b", since));
    expect((error as HttpError).status).toBe(400);
    expect(unread.calls).toHaveLength(3);
  });

  it("does not post a note again when its first post failed on the way, or Linear could not be asked about it", async () => {
    // The first try may have got there: only Linear's no, and its word that it has no such comment, sends it again.
    const timedOut = fakeFetch((call) =>
      sentTo(call).query.includes("commentCreate") ? { status: 503, text: "unavailable" } : { body: { errors: [{ message: "Entity not found: Comment" }] } },
    );
    expect((await failure(new LinearClient("k", timedOut.fetchImpl).postNote("i", "note-id-1", "b"))).message).toContain("503");
    expect(timedOut.calls).toHaveLength(2);

    const notAsked = fakeFetch((call) =>
      sentTo(call).query.includes("commentCreate") ? { body: { errors: [{ message: "Body too long" }] } } : { status: 500, text: "down" },
    );
    expect((await failure(new LinearClient("k", notAsked.fetchImpl).postNote("i", "note-id-1", "b"))).message).toBe("Linear: Body too long");
    expect(notAsked.calls).toHaveLength(2);

    // Refused twice, the second no is the one thrown: Linear said it of the note itself.
    const tooLong = fakeFetch((call) =>
      sentTo(call).query.includes("commentCreate")
        ? { status: 400, body: { errors: [{ message: "Body too long" }] } }
        : { body: { data: { comment: null } } },
    );
    const error = await failure(new LinearClient("k", tooLong.fetchImpl).postNote("i", "note-id-1", "b"));
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
    expect(tooLong.calls).toHaveLength(3);
  });

  it("names the owner of the key", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { viewer: { id: "u1", name: "A Person" } } },
    }));
    expect(await new LinearClient("k", fetchImpl).viewer()).toEqual({ id: "u1", name: "A Person" });
    expect(sentTo(calls[0]!).query).toContain("viewer { id name }");
  });
});

// --- GitHub ---------------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// GitHub hands out an App's key in this form.
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

function readJwt(jwt: string) {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  return {
    parts: jwt.split(".").length,
    valid: verifier.verify(publicKey, Buffer.from(signature, "base64url")),
    header: decode(header),
    payload: decode(payload),
  };
}

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

describe("the GitHub App", () => {
  it("signs a short-lived token GitHub can verify", () => {
    const jwt = readJwt(appJwt("123456", PEM, NOW_S));
    expect(jwt.parts).toBe(3);
    expect(jwt.valid).toBe(true);
    expect(jwt.header).toEqual({ alg: "RS256", typ: "JWT" });
    // Issued a minute in the past for clock drift. GitHub allows ten minutes at most.
    expect(jwt.payload).toEqual({ iat: NOW_S - 60, exp: NOW_S + 540, iss: "123456" });
    expect(jwt.payload.exp - jwt.payload.iat).toBeLessThanOrEqual(600);
  });

  it("accepts a key whose line breaks were pasted as the two characters \\n", () => {
    const pasted = PEM.replace(/\n/g, "\\n");
    expect(pasted).not.toContain("\n");
    expect(normalisePem(pasted)).toBe(PEM);
    expect(normalisePem(PEM)).toBe(PEM);
    expect(readJwt(appJwt("123456", pasted, NOW_S)).valid).toBe(true);
  });

  it("finds where it is installed, speaking as the App", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { id: 9001 } }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    expect(await app.repoInstallationId("acme", "site")).toBe(9001);
    const call = calls[0]!;
    expect(call.method).toBe("GET");
    expect(call.url).toBe("https://api.github.com/repos/acme/site/installation");
    expect(call.headers.accept).toBe("application/vnd.github+json");
    expect(call.headers["user-agent"]).toBeTruthy();
    const bearer = /^Bearer (.+)$/.exec(call.headers.authorization ?? "")?.[1] ?? "";
    const jwt = readJwt(bearer);
    expect(jwt.valid).toBe(true);
    expect(jwt.payload.iss).toBe("123456");
    expect(jwt.payload.exp).toBe(NOW_S + 540);
  });

  it("answers null where it is not installed, and fails on anything else", async () => {
    const missing = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    const app = (fetchImpl: FetchLike) => new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    expect(await app(missing.fetchImpl).repoInstallationId("acme", "nope")).toBeNull();
    const broken = fakeFetch(() => ({ status: 401, body: { message: "Bad credentials" } }));
    const error = await failure(app(broken.fetchImpl).repoInstallationId("acme", "x"));
    expect(error.status).toBe(401);
  });

  it("asks for a token for one repository, with no more than the job needs", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { token: "ghs_issued", expires_at: "2027-01-15T09:00:00Z", permissions: {} },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);

    expect(await app.createRepoToken(9001, "site", "write")).toEqual({
      token: "ghs_issued",
      expiresAt: "2027-01-15T09:00:00Z",
    });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.github.com/app/installations/9001/access_tokens");
    expect(calls[0]!.body).toEqual({
      repositories: ["site"],
      permissions: {
        contents: "write",
        pull_requests: "write",
        checks: "read",
        statuses: "read",
        actions: "read",
      },
    });

    await app.createRepoToken(9001, "site", "read");
    expect(calls[1]!.body).toEqual({
      repositories: ["site"],
      permissions: { contents: "read" },
    });

    // Runners and Releases read Actions; re-running a job is the one thing that writes.
    await app.createRepoToken(9001, "site", "actions");
    expect(calls[2]!.body).toEqual({ repositories: ["site"], permissions: { actions: "read" } });
    await app.createRepoToken(9001, "site", "rerun");
    expect(calls[3]!.body).toEqual({ repositories: ["site"], permissions: { actions: "write" } });
  });

  it("asks for one token that reads several repositories, for a planning run", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { token: "ghs_three", expires_at: "2027-01-15T09:00:00Z" },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    const names = ["api", "app", "site"];
    expect((await app.createRepoToken(9001, names, "read")).token).toBe("ghs_three");
    expect(calls[0]!.body).toEqual({ repositories: names, permissions: { contents: "read" } });
    // A token for no repository at all would be a token for every one the App is on.
    await expect(app.createRepoToken(9001, [], "read")).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("asks for a token that reads the code and the pull requests, for another part's change", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { token: "ghs_review", expires_at: "2027-01-15T09:00:00Z" },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    await app.createRepoToken(9001, "api", "review");
    expect(calls[0]!.body).toEqual({
      repositories: ["api"],
      permissions: { contents: "read", pull_requests: "read" },
    });
  });

  it("reads its own name", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { id: 123456, slug: "autopilot", owner: {} },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    expect(await app.describe()).toEqual({ id: 123456, slug: "autopilot", clientId: "" });
    expect(calls[0]!.url).toBe("https://api.github.com/app");
  });

  it("reads its own client id, which the web app's sign-in sends people to GitHub with", async () => {
    const { fetchImpl } = fakeFetch(() => ({
      body: { id: 123456, slug: "autopilot", client_id: "Iv23liExample" },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    expect((await app.describe()).clientId).toBe("Iv23liExample");
  });

  it("asks for a token that can only read pull requests", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { token: "ghs_pulls", expires_at: "2026-12-03T13:00:00Z" },
    }));
    const app = new GitHubApp("123456", PEM, fetchImpl, () => NOW_MS);
    await app.createRepoToken(9001, "site", "pulls");
    expect(calls[0]!.body).toEqual({
      repositories: ["site"],
      permissions: { pull_requests: "read" },
    });
  });
});

describe("a GitHub repository", () => {
  const BRANCH = "autopilot/eng-42-replace-manifest-placeholders";
  const PULLS = "https://api.github.com/repos/acme/site/pulls";
  const repoWith = (fetchImpl: FetchLike) =>
    new GitHubRepo("ghs_repo_token", "acme", "site", fetchImpl);

  it("reads the default branch and the clone address", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { default_branch: "main", clone_url: "https://github.com/acme/site.git" },
    }));
    expect(await repoWith(fetchImpl).info()).toEqual({
      defaultBranch: "main",
      cloneUrl: "https://github.com/acme/site.git",
    });
    expect(calls[0]!.url).toBe("https://api.github.com/repos/acme/site");
    expect(calls[0]!.headers.authorization).toBe("Bearer ghs_repo_token");
  });

  it("knows whether a branch exists", async () => {
    const there = fakeFetch(() => ({ body: { name: BRANCH } }));
    expect(await repoWith(there.fetchImpl).branchExists(BRANCH)).toBe(true);
    // The slash in the name stays a slash.
    expect(there.calls[0]!.url).toBe(
      `https://api.github.com/repos/acme/site/branches/${BRANCH}`,
    );
    const missing = fakeFetch(() => ({ status: 404, body: { message: "Branch not found" } }));
    expect(await repoWith(missing.fetchImpl).branchExists(BRANCH)).toBe(false);
    // "Could not tell" is not "no": the caller must not go on as if the branch were free.
    const down = fakeFetch(() => ({ status: 502, text: "Bad Gateway" }));
    expect((await failure(repoWith(down.fetchImpl).branchExists(BRANCH))).status).toBe(502);
  });

  it("opens a pull request that nobody outside can push to", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { html_url: "https://github.com/acme/site/pull/7", number: 7 },
    }));
    const pull = await repoWith(fetchImpl).openPull({
      title: "ENG-42: Replace manifest placeholders",
      head: BRANCH,
      base: "main",
      body: "## Summary",
    });
    expect(pull).toEqual({ url: "https://github.com/acme/site/pull/7", number: 7 });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(PULLS);
    expect(calls[0]!.body).toEqual({
      title: "ENG-42: Replace manifest placeholders",
      head: BRANCH,
      base: "main",
      body: "## Summary",
      maintainer_can_modify: false,
    });
  });

  it("finds the open pull request of a branch", async () => {
    const mine = {
      html_url: `${PULLS.replace("api.github.com/repos", "github.com")}/7`,
      number: 7,
      // GitHub writes names in its own letter case.
      head: { ref: BRANCH, repo: { full_name: "Acme/site" } },
    };
    const { fetchImpl, calls } = fakeFetch(() => ({ body: [mine] }));
    expect(await repoWith(fetchImpl).findPull(BRANCH)).toEqual({ url: mine.html_url, number: 7 });
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("GET");
    expect(`${url.origin}${url.pathname}`).toBe(PULLS);
    expect(url.searchParams.get("head")).toBe(`acme:${BRANCH}`);
    expect(url.searchParams.get("state")).toBe("open");

    const none = fakeFetch(() => ({ body: [] }));
    expect(await repoWith(none.fetchImpl).findPull(BRANCH)).toBeNull();
  });

  it("reads what a pull request changes, as a diff", async () => {
    const diff = "diff --git a/routes.go b/routes.go\n+\tr.Post(\"/exports\", exportOrders)\n";
    const found = fakeFetch(() => ({ text: diff }));
    expect(await repoWith(found.fetchImpl).pullDiff(48)).toBe(diff);
    expect(found.calls[0]!.method).toBe("GET");
    expect(found.calls[0]!.url).toBe(`${PULLS}/48`);
    expect(found.calls[0]!.headers.accept).toBe("application/vnd.github.diff");
    expect(found.calls[0]!.headers.authorization).toBe("Bearer ghs_repo_token");

    const none = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    expect(await repoWith(none.fetchImpl).pullDiff(48)).toBeNull();
    // GitHub refuses a diff that is too large. That is a failure, not an empty change.
    const large = fakeFetch(() => ({ status: 406, body: { message: "diff is too large" } }));
    expect((await failure(repoWith(large.fetchImpl).pullDiff(48))).status).toBe(406);
  });

  it("reads what one commit, by its id, changes against a branch, as a pull request's diff is made", async () => {
    const head = "c".repeat(40);
    const diff = "diff --git a/x b/x\n+x\n";
    const found = fakeFetch(() => ({ text: diff }));
    expect(await repoWith(found.fetchImpl).commitDiff("release/2.0", head)).toBe(diff);
    expect(found.calls[0]!.url).toBe(`${PULLS.replace(/\/pulls$/, "")}/compare/release/2.0...${head}`);
    expect(found.calls[0]!.headers.accept).toBe("application/vnd.github.diff");
    const none = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    expect(await repoWith(none.fetchImpl).commitDiff("main", head)).toBeNull();
    // Never a branch's name or a short id in place of the commit.
    await expect(repoWith(none.fetchImpl).commitDiff("main", "main")).rejects.toThrow("not a commit");
    await expect(repoWith(none.fetchImpl).commitDiff("a..b", head)).rejects.toThrow("not a branch");
  });

  it("says how a pull request stands", async () => {
    const url = "https://github.com/acme/site/pull/48";
    const open = fakeFetch(() => ({
      body: {
        number: 48,
        html_url: url,
        state: "open",
        merged: false,
        merged_at: null,
        closed_at: null,
        head: { ref: "autopilot/eng-48-x", repo: { full_name: "acme/site" } },
        user: { login: "autopilot[bot]" },
      },
    }));
    expect(await repoWith(open.fetchImpl).pull(48)).toEqual({
      number: 48,
      url,
      state: "open",
      endedAt: null,
      mergedBy: null,
      head: { ref: "autopilot/eng-48-x", repo: "acme/site" },
      author: "autopilot[bot]",
    });
    expect(open.calls[0]!.method).toBe("GET");
    expect(open.calls[0]!.url).toBe(`${PULLS}/48`);
    expect(open.calls[0]!.headers.authorization).toBe("Bearer ghs_repo_token");

    // GitHub calls a merged pull request "closed". Only "merged" tells the two apart.
    const merged = fakeFetch(() => ({
      body: {
        number: 48,
        html_url: url,
        state: "closed",
        merged: true,
        merged_at: "2026-12-04T19:00:01Z",
        merged_by: { login: "octo-cat" },
        closed_at: "2026-12-04T19:00:01Z",
      },
    }));
    expect(await repoWith(merged.fetchImpl).pull(48)).toEqual({
      number: 48,
      url,
      state: "merged",
      endedAt: "2026-12-04T19:00:01Z",
      mergedBy: "octo-cat",
    });

    const closed = fakeFetch(() => ({
      body: { number: 48, html_url: url, state: "closed", merged: false, closed_at: "2026-12-04T20:00:00Z" },
    }));
    expect(await repoWith(closed.fetchImpl).pull(48)).toEqual({
      number: 48,
      url,
      state: "closed",
      endedAt: "2026-12-04T20:00:00Z",
      mergedBy: null,
    });

    const missing = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    expect(await repoWith(missing.fetchImpl).pull(48)).toBeNull();
    // "Could not tell" is not "gone".
    const down = fakeFetch(() => ({ status: 502, text: "Bad Gateway" }));
    expect((await failure(repoWith(down.fetchImpl).pull(48))).status).toBe(502);
  });

  it("does not take another branch's pull request for its own", async () => {
    // What GitHub sends when it ignores the filter: every open pull request.
    const others = [
      { html_url: "https://github.com/acme/site/pull/3", number: 3, head: { ref: "feature/x", repo: { full_name: "acme/site" } } },
      // A fork with a branch of the very same name.
      { html_url: "https://github.com/acme/site/pull/6", number: 6, head: { ref: BRANCH, repo: { full_name: "someone/site" } } },
      { html_url: "https://github.com/acme/site/pull/8", number: 8, head: { ref: BRANCH, repo: null } },
      { html_url: "https://github.com/acme/site/pull/4", number: 4, head: null },
      { html_url: "https://github.com/acme/site/pull/5", number: 5 },
    ];
    const { fetchImpl } = fakeFetch(() => ({ body: others }));
    expect(await repoWith(fetchImpl).findPull(BRANCH)).toBeNull();
    const odd = fakeFetch(() => ({ body: { message: "not a list" } }));
    expect(await repoWith(odd.fetchImpl).findPull(BRANCH)).toBeNull();
  });

  it("builds the bot's commit identity", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { id: 999, login: "autopilot[bot]" } }));
    expect(await botIdentity("autopilot", "ghs_repo_token", fetchImpl)).toEqual({
      name: "autopilot[bot]",
      email: "999+autopilot[bot]@users.noreply.github.com",
    });
    expect(calls[0]!.url).toBe("https://api.github.com/users/autopilot%5Bbot%5D");
  });

  it("reads the number of the account that has a login, and says when none has it", async () => {
    const found = fakeFetch(() => ({ body: { id: 4242, login: "octo-cat" } }));
    expect(await accountIdOf("octo-cat", "ghs_repo_token", found.fetchImpl)).toBe(4242);
    expect(found.calls[0]!.url).toBe("https://api.github.com/users/octo-cat");
    expect(found.calls[0]!.headers.authorization).toBe("Bearer ghs_repo_token");
    const none = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    expect(await accountIdOf("gone-cat", "ghs_repo_token", none.fetchImpl)).toBeNull();
    const down = fakeFetch(() => ({ status: 503, body: {} }));
    await expect(accountIdOf("octo-cat", "ghs_repo_token", down.fetchImpl)).rejects.toThrow();
  });
});

// --- AWS ------------------------------------------------------------------------------

const PLACEMENT = {
  clusterArn: "arn:aws:ecs:us-east-1:111122223333:cluster/acme-production",
  taskDefinition: "autopilot-worker",
  containerName: "worker",
  subnetIds: ["subnet-aaa", "subnet-bbb"],
  securityGroupId: "sg-worker",
};

const taskArn = (id: string) => `arn:aws:ecs:us-east-1:111122223333:task/acme-production/${id}`;

function fakeAws(answer: (command: unknown, index: number) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      return answer(command, sent.length - 1);
    },
  };
  // The launcher needs nothing of a client but `send`.
  return { client: client as never, sent };
}

const RUN_TOKEN = "v1.the-run-token.signature";

function ecsTask(id: string, more: Record<string, unknown> = {}) {
  return {
    taskArn: taskArn(id),
    lastStatus: "RUNNING",
    startedBy: "autopilot/eng-42",
    createdAt: new Date("2026-12-03T10:00:00Z"),
    containers: [
      { name: "sidecar", exitCode: 0, reason: "not the worker" },
      { name: "worker" },
    ],
    overrides: {
      containerOverrides: [
        {
          name: "worker",
          environment: [
            { name: "AUTOPILOT_RUN_ID", value: "abc123abc123" },
            { name: "AUTOPILOT_RUN_TOKEN", value: RUN_TOKEN },
            { name: "AUTOPILOT_CONTROL_URL", value: "https://x.lambda-url.us-east-1.on.aws" },
          ],
        },
      ],
    },
    ...more,
  };
}

describe("finding out who is signing in", () => {
  const input = {
    clientId: "Iv23liExample",
    clientSecret: "client-secret-value",
    code: "code-from-github",
    redirectUri: "https://abc123.lambda-url.us-east-1.on.aws/auth/callback",
    codeVerifier: "v".repeat(43),
  };

  it("trades the code for the person's identity and GitHub's permission for them, and nothing else", async () => {
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url.includes("/login/oauth/access_token")
        ? { body: { access_token: "ghu_person_token", token_type: "bearer", scope: "" } }
        : call.url.endsWith("/user/emails")
          ? {
              body: [
                { email: "old@example.com", primary: false, verified: true },
                { email: "unchecked@example.com", primary: true, verified: false },
                { email: "octo@example.com", primary: true, verified: true },
              ],
            }
          : {
              body: {
                id: 4242,
                login: "octo-cat",
                name: "Octo Cat",
                avatar_url: "https://avatars.githubusercontent.com/u/4242?v=4",
                email: "someone@example.com",
              },
            },
    );
    // Only these six fields, and the permission apart, for sign-in to keep or drop: nothing else
    // GitHub says about the person. The verified emails, the primary first, and the profile's
    // own: an unverified one is left out.
    expect(await identifyPerson(input, fetchImpl)).toEqual({
      id: 4242,
      login: "octo-cat",
      name: "Octo Cat",
      avatarUrl: "https://avatars.githubusercontent.com/u/4242?v=4",
      publicEmail: "someone@example.com",
      verifiedEmails: ["octo@example.com", "old@example.com"],
      grant: { accessToken: "ghu_person_token", accessExpiresAt: null, refreshToken: null, refreshExpiresAt: null },
    });

    const [trade, who, emails] = calls as [Call, Call, Call];
    // The secret and the code travel in the body. An address ends up in logs; a body does not.
    expect(trade.url).toBe("https://github.com/login/oauth/access_token");
    expect(trade.method).toBe("POST");
    expect(trade.headers.accept).toBe("application/json");
    expect(trade.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(trade.body as string))).toEqual({
      client_id: "Iv23liExample",
      client_secret: "client-secret-value",
      code: "code-from-github",
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    expect(who.url).toBe("https://api.github.com/user");
    expect(who.method).toBe("GET");
    expect(who.headers.authorization).toBe("Bearer ghu_person_token");
    expect(emails.url).toBe("https://api.github.com/user/emails");
    expect(emails.method).toBe("GET");
    expect(emails.headers.authorization).toBe("Bearer ghu_person_token");
    expect(calls).toHaveLength(3);
  });

  it("says when the App may not read the person's emails, keeps the profile's, and goes on without one", async () => {
    const profile = fakeFetch((call) =>
      call.url.includes("access_token")
        ? { body: { access_token: "ghu_x" } }
        : call.url.endsWith("/user/emails")
          ? { status: 403, body: { message: "Resource not accessible by integration" } }
          : { body: { id: 7, login: "plain", name: null, avatar_url: null, email: "plain@example.com" } },
    );
    expect(await identifyPerson(input, profile.fetchImpl)).toMatchObject({ publicEmail: "plain@example.com", verifiedEmails: null });
    const none = fakeFetch((call) =>
      call.url.includes("access_token")
        ? { body: { access_token: "ghu_x" } }
        : call.url.endsWith("/user/emails")
          ? { status: 500, text: "down" }
          : { body: { id: 7, login: "plain", name: null, avatar_url: null, email: null } },
    );
    expect(await identifyPerson(input, none.fetchImpl)).toMatchObject({ publicEmail: null, verifiedEmails: null });
  });

  it("answers null when GitHub does not accept the code, and asks nothing more", async () => {
    // GitHub says this with status 200.
    const refused = fakeFetch(() => ({
      body: { error: "bad_verification_code", error_description: "The code passed is incorrect or expired." },
    }));
    expect(await identifyPerson(input, refused.fetchImpl)).toBeNull();
    expect(refused.calls).toHaveLength(1);
  });

  it("fails with GitHub's own word when the setup is at fault, so that it can be put right", async () => {
    const wrongSecret = fakeFetch(() => ({
      body: {
        error: "incorrect_client_credentials",
        error_description: "The client_id and/or client_secret passed are incorrect.",
      },
    }));
    expect((await failure(identifyPerson(input, wrongSecret.fetchImpl))).message).toBe(
      "GitHub refused the sign-in: incorrect_client_credentials",
    );
    expect(wrongSecret.calls).toHaveLength(1);
    const empty = fakeFetch(() => ({ body: { access_token: "" } }));
    expect((await failure(identifyPerson(input, empty.fetchImpl))).message).toBe(
      "GitHub refused the sign-in: no token in its answer",
    );
    // Only GitHub's short word is repeated, never free text.
    const odd = fakeFetch(() => ({ body: { error: `<script>alert(1)</script> ${"a".repeat(100)}` } }));
    expect((await failure(identifyPerson(input, odd.fetchImpl))).message).toMatch(
      /^GitHub refused the sign-in: [a-z_]{60}$/,
    );
  });

  it("fills in what a person may lack, and fails when GitHub does not say who it is", async () => {
    const plain = fakeFetch((call) =>
      call.url.includes("access_token")
        ? { body: { access_token: "ghu_x" } }
        : { body: { id: 7, login: "plain", name: "", avatar_url: null } },
    );
    expect(await identifyPerson(input, plain.fetchImpl)).toEqual({
      id: 7,
      login: "plain",
      name: null,
      avatarUrl: null,
      publicEmail: null,
      verifiedEmails: null,
      grant: { accessToken: "ghu_x", accessExpiresAt: null, refreshToken: null, refreshExpiresAt: null },
    });

    const nobody = fakeFetch((call) =>
      call.url.includes("access_token") ? { body: { access_token: "ghu_x" } } : { body: { login: "x" } },
    );
    expect((await failure(identifyPerson(input, nobody.fetchImpl))).message).toBe(
      "GitHub did not say who signed in",
    );
  });

  it("never repeats the secret, the code or the person's token in a failure", async () => {
    // Even when the answer itself repeats what it was sent.
    const echo = "client_secret=client-secret-value&code=code-from-github token ghu_person_token";
    const down = fakeFetch(() => ({ status: 500, text: `Server Error: ${echo}` }));
    const tradeFailed = await failure(identifyPerson(input, down.fetchImpl));
    const denied = fakeFetch((call) =>
      call.url.includes("access_token")
        ? { body: { access_token: "ghu_person_token" } }
        : { status: 401, body: { message: `Bad credentials: ${echo}` } },
    );
    const whoFailed = await failure(identifyPerson(input, denied.fetchImpl));
    for (const error of [tradeFailed, whoFailed]) {
      const shown = `${error.message} ${error.bodySnippet ?? ""}`;
      expect(shown).not.toContain("client-secret-value");
      expect(shown).not.toContain("code-from-github");
      expect(shown).not.toContain("ghu_person_token");
    }
    expect(tradeFailed.status).toBe(500);
    expect(whoFailed.status).toBe(401);
  });
});

describe("starting a worker task", () => {
  it("starts one Fargate task, placed by the function's own configuration", async () => {
    const { client, sent } = fakeAws(() => ({ tasks: [{ taskArn: taskArn("t1") }] }));
    const arn = await new WorkerLauncher(PLACEMENT, client).launch({
      issueKey: "ENG-42",
      clientToken: "d".repeat(64),
      environment: { AUTOPILOT_RUN_ID: "abc123abc123", AUTOPILOT_RUN_TOKEN: RUN_TOKEN },
    });
    expect(arn).toBe(taskArn("t1"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(RunTaskCommand);
    expect((sent[0] as RunTaskCommand).input).toEqual({
      cluster: PLACEMENT.clusterArn,
      taskDefinition: "autopilot-worker",
      // The shared cluster's own default is EC2. The worker must never land there.
      launchType: "FARGATE",
      count: 1,
      clientToken: "d".repeat(64),
      startedBy: "autopilot/eng-42",
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: ["subnet-aaa", "subnet-bbb"],
          securityGroups: ["sg-worker"],
          assignPublicIp: "ENABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: "worker",
            environment: [
              { name: "AUTOPILOT_RUN_ID", value: "abc123abc123" },
              { name: "AUTOPILOT_RUN_TOKEN", value: RUN_TOKEN },
            ],
          },
        ],
      },
      // The function's role may start and describe only tasks that carry this tag.
      tags: [{ key: "Project", value: "autopilot" }],
    });
  });

  it("says why when ECS starts nothing", async () => {
    const refused = fakeAws(() => ({ tasks: [], failures: [{ reason: "RESOURCE:FARGATE" }] }));
    const launch = (client: never) =>
      new WorkerLauncher(PLACEMENT, client).launch({ issueKey: "ENG-42", clientToken: "t", environment: {} });
    expect((await failure(launch(refused.client))).message).toBe(
      "ECS did not start the task: RESOURCE:FARGATE",
    );
    const nothing = fakeAws(() => ({ tasks: [] }));
    expect((await failure(launch(nothing.client))).message).toBe("ECS did not return a task");
  });

  it("says so in its own words when ECS holds another request under the token", async () => {
    // What ECS answers to a different request under a client token it already knows.
    const conflict = (resourceIds?: unknown) =>
      fakeAws(() => {
        throw Object.assign(new Error("The provided clientToken is already in use"), {
          name: "ConflictException",
          ...(resourceIds === undefined ? {} : { resourceIds }),
        });
      });
    const launch = (client: never) =>
      new WorkerLauncher(PLACEMENT, client).launch({ issueKey: "ENG-42", clientToken: "t", environment: {} });

    const refused = await failure(launch(conflict([taskArn("t1"), 7, taskArn("t2")]).client));
    expect(refused).toBeInstanceOf(LaunchConflict);
    // The tasks the other request started, and nothing else ECS may have put there.
    expect((refused as LaunchConflict).taskArns).toEqual([taskArn("t1"), taskArn("t2")]);
    expect((await failure(launch(conflict().client)) as LaunchConflict).taskArns).toEqual([]);

    // Any other failure is passed on as it is.
    const down = fakeAws(() => {
      throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    });
    const other = await failure(launch(down.client));
    expect(other).not.toBeInstanceOf(LaunchConflict);
    expect(other.message).toBe("Rate exceeded");
  });

  it("refuses a ticket id that is not one, before asking ECS anything", async () => {
    const { client, sent } = fakeAws(() => ({}));
    const launcher = new WorkerLauncher(PLACEMENT, client);
    await failure(launcher.launch({ issueKey: "ENG-42/../x", clientToken: "t", environment: {} }));
    await failure(launcher.findForIssue("not a key"));
    expect(sent).toHaveLength(0);
  });
});

describe("looking at worker tasks", () => {
  it("counts the running ones by family, across pages", async () => {
    const { client, sent } = fakeAws((_command, index) =>
      index === 0 ? { taskArns: ["a", "b"], nextToken: "page-2" } : { taskArns: ["c"] },
    );
    expect(await new WorkerLauncher(PLACEMENT, client).countRunning()).toBe(3);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBeInstanceOf(ListTasksCommand);
    expect((sent[0] as ListTasksCommand).input).toEqual({
      cluster: PLACEMENT.clusterArn,
      family: "autopilot-worker",
      desiredStatus: "RUNNING",
    });
    expect((sent[1] as ListTasksCommand).input.nextToken).toBe("page-2");
  });

  it("finds the tasks of one ticket", async () => {
    const { client, sent } = fakeAws(() => ({ taskArns: [taskArn("t1")] }));
    expect(await new WorkerLauncher(PLACEMENT, client).findForIssue("ENG-42")).toEqual([taskArn("t1")]);
    // ECS takes startedBy only as the one filter of a request.
    expect((sent[0] as ListTasksCommand).input).toEqual({
      cluster: PLACEMENT.clusterArn,
      startedBy: "autopilot/eng-42",
    });
    const none = fakeAws(() => ({}));
    expect(await new WorkerLauncher(PLACEMENT, none.client).findForIssue("ENG-42")).toEqual([]);
  });

  it("reads back a task's state, its run and where it calls back, and never the run's token", async () => {
    const stopped = ecsTask("t1", {
      lastStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      stoppedReason: "Essential container in task exited",
      containers: [
        { name: "sidecar", exitCode: 0, reason: "not the worker" },
        { name: "worker", exitCode: 137, reason: "OutOfMemoryError: container killed" },
      ],
    });
    const { client, sent } = fakeAws(() => ({ tasks: [stopped] }));
    const state = await new WorkerLauncher(PLACEMENT, client).describe(taskArn("t1"));
    expect(state).toEqual({
      lastStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      stoppedReason: "Essential container in task exited",
      containerReason: "OutOfMemoryError: container killed",
      exitCode: 137,
      runId: "abc123abc123",
      controlUrl: "https://x.lambda-url.us-east-1.on.aws",
    });
    expect(JSON.stringify(state)).not.toContain("the-run-token");
    expect(sent[0]).toBeInstanceOf(DescribeTasksCommand);
    expect((sent[0] as DescribeTasksCommand).input).toEqual({
      cluster: PLACEMENT.clusterArn,
      tasks: [taskArn("t1")],
    });

    const unknown = fakeAws(() => ({ tasks: [], failures: [{ reason: "MISSING" }] }));
    expect(await new WorkerLauncher(PLACEMENT, unknown.client).describe(taskArn("gone"))).toBeNull();
  });

  it("lists the tasks ECS still remembers, oldest first", async () => {
    const older = ecsTask("old", {
      lastStatus: "STOPPED",
      stopCode: "TaskFailedToStart",
      stoppedReason: "CannotPullContainerError: image not found",
      createdAt: new Date("2026-12-03T09:00:00Z"),
      stoppedAt: new Date("2026-12-03T09:01:00Z"),
    });
    const newer = ecsTask("new");
    const { client, sent } = fakeAws((command) => {
      if (command instanceof ListTasksCommand) {
        return { taskArns: command.input.desiredStatus === "RUNNING" ? [taskArn("new")] : [taskArn("old")] };
      }
      return { tasks: [newer, older] };
    });
    const tasks = await new WorkerLauncher(PLACEMENT, client).recentTasks();
    expect(tasks).toEqual([
      {
        taskId: "old",
        startedBy: "autopilot/eng-42",
        createdAt: "2026-12-03T09:00:00.000Z",
        stoppedAt: "2026-12-03T09:01:00.000Z",
        lastStatus: "STOPPED",
        stopCode: "TaskFailedToStart",
        stoppedReason: "CannotPullContainerError: image not found",
        runId: "abc123abc123",
        controlUrl: "https://x.lambda-url.us-east-1.on.aws",
      },
      {
        taskId: "new",
        startedBy: "autopilot/eng-42",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastStatus: "RUNNING",
        runId: "abc123abc123",
        controlUrl: "https://x.lambda-url.us-east-1.on.aws",
      },
    ]);
    expect(JSON.stringify(tasks)).not.toContain("the-run-token");

    const lists = sent.filter((command) => command instanceof ListTasksCommand) as ListTasksCommand[];
    expect(lists.map((command) => command.input)).toEqual([
      { cluster: PLACEMENT.clusterArn, family: PLACEMENT.taskDefinition, desiredStatus: "RUNNING", maxResults: 100 },
      { cluster: PLACEMENT.clusterArn, family: PLACEMENT.taskDefinition, desiredStatus: "STOPPED", maxResults: 100 },
    ]);
    const describes = sent.filter((command) => command instanceof DescribeTasksCommand) as DescribeTasksCommand[];
    expect(describes).toHaveLength(1);
    expect(describes[0]!.input.tasks).toEqual([taskArn("new"), taskArn("old")]);
  });

  it("lists every running task, page by page, and describes them 100 at a time", async () => {
    // Runs have no cap on how many go at once: a running task left out would be taken for over.
    const running = Array.from({ length: 150 }, (_, n) => `run${n}`);
    const { client, sent } = fakeAws((command) => {
      if (command instanceof ListTasksCommand) {
        if (command.input.desiredStatus === "STOPPED") return { taskArns: [] };
        return command.input.nextToken === undefined
          ? { taskArns: running.slice(0, 100).map(taskArn), nextToken: "page-2" }
          : { taskArns: running.slice(100).map(taskArn) };
      }
      const asked = (command as DescribeTasksCommand).input.tasks ?? [];
      return { tasks: asked.map((arn) => ecsTask(arn.split("/").pop()!)) };
    });
    const tasks = await new WorkerLauncher(PLACEMENT, client).recentTasks();
    expect(tasks).toHaveLength(150);
    const lists = sent.filter((command) => command instanceof ListTasksCommand) as ListTasksCommand[];
    expect(lists.map((command) => [command.input.desiredStatus, command.input.nextToken])).toEqual([
      ["RUNNING", undefined],
      ["RUNNING", "page-2"],
      ["STOPPED", undefined],
    ]);
    const describes = sent.filter((command) => command instanceof DescribeTasksCommand) as DescribeTasksCommand[];
    expect(describes.map((command) => command.input.tasks?.length)).toEqual([100, 50]);
  });

  it("lists every stopped task ECS remembers, page by page", async () => {
    // Fifteen workers lost at once: each is a run the tick must see, to start it again.
    const stopped = Array.from({ length: 15 }, (_, n) => `gone${n}`);
    const { client, sent } = fakeAws((command) => {
      if (command instanceof ListTasksCommand) {
        if (command.input.desiredStatus === "RUNNING") return { taskArns: [] };
        return command.input.nextToken === undefined
          ? { taskArns: stopped.slice(0, 10).map(taskArn), nextToken: "page-2" }
          : { taskArns: stopped.slice(10).map(taskArn) };
      }
      const asked = (command as DescribeTasksCommand).input.tasks ?? [];
      return { tasks: asked.map((arn) => ecsTask(arn.split("/").pop()!, { lastStatus: "STOPPED" })) };
    });
    const tasks = await new WorkerLauncher(PLACEMENT, client).recentTasks();
    expect(tasks.map((task) => task.taskId).sort()).toEqual([...stopped].sort());
    const lists = sent.filter((command) => command instanceof ListTasksCommand) as ListTasksCommand[];
    expect(lists.map((command) => [command.input.desiredStatus, command.input.nextToken])).toEqual([
      ["RUNNING", undefined],
      ["STOPPED", undefined],
      ["STOPPED", "page-2"],
    ]);
  });

  it("asks ECS nothing more when there are no tasks", async () => {
    const { client, sent } = fakeAws(() => ({ taskArns: [] }));
    expect(await new WorkerLauncher(PLACEMENT, client).recentTasks()).toEqual([]);
    expect(sent.every((command) => command instanceof ListTasksCommand)).toBe(true);
  });

  it("still lists the rest when it may not read one task", async () => {
    // A task of the worker's family started without Autopilot's tag. The role may not
    // describe it, and ECS may then refuse the whole request.
    const { client } = fakeAws((command) => {
      if (command instanceof ListTasksCommand) {
        return { taskArns: command.input.desiredStatus === "RUNNING" ? [taskArn("mine"), taskArn("foreign")] : [] };
      }
      const asked = (command as DescribeTasksCommand).input.tasks ?? [];
      if (asked.includes(taskArn("foreign"))) {
        throw Object.assign(new Error("User is not authorized to perform: ecs:DescribeTasks"), {
          name: "AccessDeniedException",
        });
      }
      return { tasks: asked.map((arn) => ecsTask(arn.split("/").pop()!)) };
    });
    const tasks = await new WorkerLauncher(PLACEMENT, client).recentTasks();
    expect(tasks.map((task) => [task.taskId, task.lastStatus])).toEqual([
      ["foreign", UNREADABLE],
      ["mine", "RUNNING"],
    ]);
  });

  it("shows a task that ECS listed and then left out of its answer", async () => {
    const { client } = fakeAws((command) => {
      if (command instanceof ListTasksCommand) {
        return { taskArns: command.input.desiredStatus === "RUNNING" ? [taskArn("mine"), taskArn("left-out")] : [] };
      }
      return { tasks: [ecsTask("mine")], failures: [{ arn: taskArn("left-out"), reason: "MISSING" }] };
    });
    const tasks = await new WorkerLauncher(PLACEMENT, client).recentTasks();
    expect(tasks.map((task) => [task.taskId, task.lastStatus]).sort()).toEqual([
      ["left-out", UNREADABLE],
      ["mine", "RUNNING"],
    ]);
  });
});

describe("secrets and jobs", () => {
  const secretClient = (answer: unknown) => fakeAws(() => answer);

  it("reads a secret that is one JSON object of strings", async () => {
    const { client, sent } = secretClient({
      SecretString: JSON.stringify({ LINEAR_API_KEY: "lin_api_x", count: 3, nested: { a: 1 }, EMPTY: "" }),
    });
    expect(await loadSecretJson("autopilot/control", client)).toEqual({
      LINEAR_API_KEY: "lin_api_x",
      EMPTY: "",
    });
    expect(sent[0]).toBeInstanceOf(GetSecretValueCommand);
    expect((sent[0] as GetSecretValueCommand).input).toEqual({ SecretId: "autopilot/control" });
  });

  it("says what is wrong with a secret, without repeating any of it", async () => {
    const cases: [unknown, string][] = [
      [{}, "The secret has no value yet"],
      [{ SecretString: "" }, "The secret has no value yet"],
      [{ SecretString: "lin_api_pasted-as-plain-text" }, "The secret is not a JSON object"],
      [{ SecretString: '["lin_api_in-a-list"]' }, "The secret is not a JSON object"],
      [{ SecretString: "null" }, "The secret is not a JSON object"],
    ];
    for (const [answer, message] of cases) {
      const error = await failure(loadSecretJson("s", secretClient(answer).client));
      expect(error.message).toBe(message);
    }
  });

  it("hands a job to the function without waiting for it", async () => {
    const job = { kind: "watch", runId: "abc123abc123", pass: 2 };
    const { client, sent } = fakeAws(() => ({ StatusCode: 202 }));
    await invokeAsync("autopilot-control", job, client);
    expect(sent[0]).toBeInstanceOf(InvokeCommand);
    const input = (sent[0] as InvokeCommand).input;
    expect(input.FunctionName).toBe("autopilot-control");
    expect(input.InvocationType).toBe("Event");
    expect(JSON.parse(Buffer.from(input.Payload as Uint8Array).toString("utf8"))).toEqual(job);

    const refused = fakeAws(() => ({ StatusCode: 200 }));
    expect((await failure(invokeAsync("f", job, refused.client))).message).toBe(
      "Lambda did not accept the job (status 200)",
    );
  });
});

// --- What Home reads before Autopilot has done anything --------------------------------

describe("Linear, for Home's backlog and its Send button", () => {
  const RAW_OPEN = {
    id: "issue-uuid-7",
    identifier: "ENG-7",
    title: "[FE-web] Show the total",
    description: "Done when the total shows.",
    url: "https://linear.app/acme/issue/ENG-7/show-the-total",
    updatedAt: "2026-12-01T10:00:00.000Z",
    priority: 2,
    state: { name: "Backlog", type: "backlog" },
    assignee: { id: "lin-priya", name: "Priya Shah", displayName: "priya" },
    labels: { nodes: [{ name: "Improvement" }, { name: null }] },
    children: { nodes: [{ id: "c1" }, { id: "c2" }] },
  };

  it("says what state a ticket is in, when Linear says", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { data: { issue: { ...RAW_ISSUE, state: { type: "started" } } } },
    }));
    expect(await new LinearClient("k", fetchImpl).getIssue("ENG-42")).toEqual({ ...ISSUE, stateType: "started" });
    expect(sentTo(calls[0]!).query).toContain("state { type }");
  });

  it("counts a ticket's child tickets, when Linear gives them", async () => {
    const children = { nodes: [{ id: "c1" }, { id: "c2" }, { id: "c3" }] };
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { issue: { ...RAW_ISSUE, children } } } }));
    expect(await new LinearClient("k", fetchImpl).getIssue("ENG-42")).toEqual({ ...ISSUE, children: 3 });
    expect(sentTo(calls[0]!).query).toContain("children(first: 50) { nodes { id } }");
    expect(balanced(sentTo(calls[0]!).query)).toBe(true);
    const none = fakeFetch(() => ({ body: { data: { issue: { ...RAW_ISSUE, children: { nodes: [] } } } } }));
    expect(await new LinearClient("k", none.fetchImpl).getIssue("ENG-42")).toEqual({ ...ISSUE, children: 0 });
  });

  it("lists the team's open tickets, the most recently changed first", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issues: {
            nodes: [
              RAW_OPEN,
              { ...RAW_OPEN, id: "b", description: null, priority: null, state: null, assignee: null, labels: null, children: null },
              { ...RAW_OPEN, id: "c", assignee: { name: "Sam Lee", displayName: "" } },
            ],
            pageInfo: { hasNextPage: true },
          },
        },
      },
    }));
    const open = await new LinearClient("k", fetchImpl).openIssues({ teamKey: "ENG", first: 100 });
    expect(open.more).toBe(true);
    expect(open.issues[0]).toEqual({
      id: "issue-uuid-7",
      identifier: "ENG-7",
      title: "[FE-web] Show the total",
      description: "Done when the total shows.",
      url: "https://linear.app/acme/issue/ENG-7/show-the-total",
      updatedAt: "2026-12-01T10:00:00.000Z",
      priority: 2,
      assignee: "priya",
      assignedTo: { id: "lin-priya", name: "Priya Shah" },
      stateName: "Backlog",
      stateType: "backlog",
      labels: ["Improvement"],
      children: 2,
    });
    expect(open.issues[1]).toMatchObject({ description: "", priority: 0, assignee: null, assignedTo: null, stateName: "", stateType: "", labels: [], children: 0 });
    // A person with no username is named by their name.
    expect(open.issues[2]).toMatchObject({ assignee: "Sam Lee" });

    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ team: "ENG", first: 100 });
    expect(query).toContain("orderBy: updatedAt");
    expect(query).toContain('state: { type: { nin: ["completed", "canceled", "duplicate"] } }');
    expect(query).toContain("assignee { id name displayName }");
    expect(balanced(query)).toBe(true);
  });

  it("says whose each ticket is, fifty to a request, leaving out keys of another team", async () => {
    const keys = Array.from({ length: 51 }, (_, i) => `ENG-${i + 1}`);
    const { fetchImpl, calls } = fakeFetch((call) => {
      const { variables } = sentTo(call);
      const numbers = variables.numbers as number[];
      return {
        body: {
          data: {
            issues: {
              nodes: numbers.map((n) => ({
                identifier: `ENG-${n}`,
                assignee: n === 1 ? { id: "lin-sam", name: "", displayName: "sam" } : n === 2 ? { id: "lin-priya", name: "Priya Shah" } : null,
              })),
            },
          },
        },
      };
    });
    const found = await new LinearClient("k", fetchImpl).assignees("ENG", [...keys, "OPS-1", "ENG-1"]);
    expect(calls).toHaveLength(2);
    expect(sentTo(calls[0]!).variables).toMatchObject({ team: "ENG", first: 50 });
    expect((sentTo(calls[1]!).variables.numbers as number[])).toEqual([51]);
    expect(sentTo(calls[0]!).query).toContain("number: { in: $numbers }");
    // A person without a name is named by their display name.
    expect(found.get("ENG-1")).toEqual({ id: "lin-sam", name: "sam" });
    expect(found.get("ENG-2")).toEqual({ id: "lin-priya", name: "Priya Shah" });
    expect(found.get("ENG-3")).toBeNull();
    expect(found.has("OPS-1")).toBe(false);
    expect(found.size).toBe(51);
  });

  it("reads whose tickets are by their numbers: the assignee and who created each, none for an integration", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: {
        data: {
          issues: {
            nodes: [
              { identifier: "ENG-1", assignee: null, creator: { id: "lin-sam" } },
              { identifier: "ENG-2", assignee: { id: "lin-priya", name: "Priya Shah" }, creator: null },
            ],
          },
        },
      },
    }));
    const found = await new LinearClient("k", fetchImpl).ticketPeople("ENG", ["ENG-1", "ENG-2"]);
    expect(sentTo(calls[0]!).query).toContain("creator { id }");
    expect(found.get("ENG-1")).toEqual({ assignee: null, creator: "lin-sam" });
    expect(found.get("ENG-2")).toEqual({ assignee: { id: "lin-priya", name: "Priya Shah" }, creator: null });
  });

  it("assigns a ticket to one person, and says when Linear does not", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ body: { data: { issueUpdate: { success: true } } } }));
    await new LinearClient("k", fetchImpl).assign("issue-uuid-7", "lin-sam");
    const { query, variables } = sentTo(calls[0]!);
    expect(variables).toEqual({ id: "issue-uuid-7", assignee: "lin-sam" });
    expect(query).toContain("issueUpdate(id: $id, input: { assigneeId: $assignee })");
    const refused = fakeFetch(() => ({ body: { data: { issueUpdate: { success: false } } } }));
    await expect(new LinearClient("k", refused.fetchImpl).assign("issue-uuid-7", "lin-sam")).rejects.toThrow("not assigned");
  });

  it("puts the team's label on a ticket, or the workspace's when the team has none", async () => {
    const labels = (nodes: unknown[]) => ({ body: { data: { issueLabels: { nodes } } } });
    const added = { body: { data: { issueAddLabel: { success: true } } } };
    const both = fakeFetch((call) =>
      sentTo(call).query.includes("issueAddLabel")
        ? added
        : labels([
            { id: "workspace-label", name: "autopilot", team: null },
            { id: "other-team-label", name: "Autopilot", team: { key: "OPS" } },
            { id: "team-label", name: "Autopilot", team: { key: "ENG" } },
          ]),
    );
    expect(await new LinearClient("k", both.fetchImpl).addLabel("issue-uuid-7", "ENG", "autopilot")).toBe(true);
    expect(sentTo(both.calls[0]!).variables).toEqual({ name: "autopilot" });
    expect(sentTo(both.calls[0]!).query).toContain("eqIgnoreCase: $name");
    expect(sentTo(both.calls[1]!).variables).toEqual({ id: "issue-uuid-7", labelId: "team-label" });
    expect(balanced(sentTo(both.calls[1]!).query)).toBe(true);

    const workspace = fakeFetch((call) =>
      sentTo(call).query.includes("issueAddLabel")
        ? added
        : labels([{ id: "workspace-label", name: "autopilot", team: null }]),
    );
    await new LinearClient("k", workspace.fetchImpl).addLabel("i", "ENG", "autopilot");
    expect(sentTo(workspace.calls[1]!).variables).toEqual({ id: "i", labelId: "workspace-label" });

    // Another team's label is not this team's. Nothing is changed.
    const none = fakeFetch(() => labels([{ id: "x", name: "autopilot", team: { key: "OPS" } }]));
    expect(await new LinearClient("k", none.fetchImpl).addLabel("i", "ENG", "autopilot")).toBe(false);
    expect(none.calls).toHaveLength(1);

    const refused = fakeFetch((call) =>
      sentTo(call).query.includes("issueAddLabel")
        ? { body: { data: { issueAddLabel: { success: false } } } }
        : labels([{ id: "team-label", name: "autopilot", team: { key: "ENG" } }]),
    );
    expect((await failure(new LinearClient("k", refused.fetchImpl).addLabel("i", "ENG", "autopilot"))).message).toBe(
      "Linear: the label was not added",
    );
  });
});

describe("a GitHub repository, for Home", () => {
  const REPO = "https://api.github.com/repos/acme/site";
  const repoWith = (fetchImpl: FetchLike) =>
    new GitHubRepo("ghs_repo_token", "acme", "site", fetchImpl);

  it("counts the open pull requests, a page of 100 at a time", async () => {
    // Page n holds pull requests from n × 100 on: no one is listed twice.
    const page = (n: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({ number: n * 100 + i }));
    const { fetchImpl, calls } = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return { body: page(n, n <= 2 ? 100 : 40) };
    });
    expect(await repoWith(fetchImpl).openPulls()).toEqual({ count: 240, more: false, drafts: 0, oldestAt: null });
    expect(calls.map((call) => call.url)).toEqual([
      `${REPO}/pulls?state=open&per_page=100&page=1`,
      `${REPO}/pulls?state=open&per_page=100&page=2`,
      `${REPO}/pulls?state=open&per_page=100&page=3`,
    ]);
    expect(calls[0]!.headers.authorization).toBe("Bearer ghs_repo_token");

    // Past the last page it reads, the count is a lower bound.
    const full = fakeFetch((call) => ({
      body: page(Number(new URL(call.url).searchParams.get("page")), 100),
    }));
    expect(await repoWith(full.fetchImpl).openPulls(2)).toMatchObject({ count: 200, more: true });
    expect(full.calls).toHaveLength(2);
  });

  it("says how many open pull requests are drafts, and when the oldest was opened, from the same pages", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: [
        { number: 1, draft: true, created_at: "2026-09-01T10:00:00Z" },
        { number: 2, draft: false, created_at: "2026-12-01T10:00:00Z" },
        { number: 3, draft: true, created_at: "not a time" },
        { number: 4 },
      ],
    }));
    expect(await repoWith(fetchImpl).openPulls()).toEqual({ count: 4, more: false, drafts: 2, oldestAt: "2026-09-01T10:00:00.000Z" });
    expect(calls).toHaveLength(1);
  });

  it("lists what was merged since a time, newest first", async () => {
    const pull = (number: number, merged_at: string | null) => ({
      number,
      title: `Change ${number}`,
      html_url: `https://github.com/acme/site/pull/${number}`,
      merged_at,
      user: { login: "octo-cat" },
      head: { ref: `octo/change-${number}` },
    });
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: [
        pull(1, "2026-11-20T10:00:00Z"),
        pull(2, null),
        pull(3, "2026-12-02T10:00:00Z"),
        { ...pull(4, "2026-12-01T10:00:00Z"), user: null, head: null, title: null },
        pull(5, "2026-10-01T10:00:00Z"),
      ],
    }));
    const { pulls: merged, more } = await repoWith(fetchImpl).mergedPulls(
      Date.parse("2026-11-15T00:00:00Z"),
    );
    expect(more).toBe(false);
    expect(merged.map((entry) => entry.number)).toEqual([3, 4, 1]);
    expect(merged[0]).toEqual({
      number: 3,
      title: "Change 3",
      url: "https://github.com/acme/site/pull/3",
      mergedAt: "2026-12-02T10:00:00.000Z",
      author: "octo-cat",
      branch: "octo/change-3",
    });
    expect(merged[1]).toMatchObject({ title: "", author: null, branch: "" });
    expect(calls.map((call) => call.url)).toEqual([
      `${REPO}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`,
    ]);
  });

  it("reads pull requests page by page until a page reaches back past the time", async () => {
    const since = Date.parse("2026-11-15T00:00:00Z");
    // 100 to a page, newest change first. Page 2 ends before the time, so page 3 is not read.
    const pull = (number: number, updated: string, merged: string | null) => ({
      number,
      html_url: `https://github.com/acme/site/pull/${number}`,
      merged_at: merged,
      updated_at: updated,
    });
    const pages: Record<string, unknown[]> = {
      "1": Array.from({ length: 100 }, (_, n) =>
        pull(n + 1, "2026-12-01T00:00:00Z", n % 2 === 0 ? "2026-11-30T00:00:00Z" : null),
      ),
      "2": [
        ...Array.from({ length: 98 }, (_, n) => pull(n + 101, "2026-11-20T00:00:00Z", null)),
        // The same pull request again: it changed while the pages were read.
        pull(1, "2026-11-20T00:00:00Z", "2026-11-30T00:00:00Z"),
        pull(200, "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z"),
      ],
    };
    // The list moved while it was read: it is read again, from the top, and holds still.
    let reads = 0;
    const { fetchImpl, calls } = fakeFetch((call) => {
      const page = new URL(call.url).searchParams.get("page") ?? "";
      if (page === "1") reads += 1;
      const body = pages[page] ?? [];
      return { body: page === "2" && reads > 1 ? body.slice(0, 98).concat(body.slice(99)) : body };
    });
    const { pulls, more } = await repoWith(fetchImpl).mergedPulls(since);
    expect(calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2", "1", "2"]);
    expect(more).toBe(false);
    expect(pulls).toHaveLength(50);

    // A list that keeps moving: the answer may be short, and says so.
    const moving = fakeFetch((call) => ({
      body: pages[new URL(call.url).searchParams.get("page") ?? ""] ?? [],
    }));
    const restless = await repoWith(moving.fetchImpl).mergedPulls(since);
    expect(moving.calls).toHaveLength(4);
    expect(restless.more).toBe(true);
    expect(restless.pulls).toHaveLength(50);

    // Pages that run out before the time say there may be more.
    const busy = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return {
        body: Array.from({ length: 100 }, (_, i) => pull(n * 100 + i, "2026-12-01T00:00:00Z", null)),
      };
    });
    expect((await repoWith(busy.fetchImpl).mergedPulls(since, 3)).more).toBe(true);
    expect(busy.calls).toHaveLength(3);
  });

  it("misses no merge when pull requests change between two pages", async () => {
    const since = Date.parse("2026-11-01T00:00:00Z");
    // 150 closed pull requests, newest change first: every third one merged, and number 101.
    const fresh = () =>
      Array.from({ length: 150 }, (_, i) => {
        const at = new Date(Date.parse("2026-12-04T00:00:00Z") - i * 8_640_000).toISOString();
        return {
          number: i + 1,
          state: "closed",
          html_url: `https://github.com/acme/site/pull/${i + 1}`,
          merged_at: i % 3 === 0 || i === 100 ? at : null,
          updated_at: at,
        };
      });
    const mergedIn = (list: ReturnType<typeof fresh>) =>
      list.filter((pull) => pull.merged_at !== null).map((pull) => pull.number).sort((a, b) => a - b);
    /**
     * GitHub's list, by the state asked for. Before page 2 is read, the pull request at `index`
     * changes and goes to the top; `reopen` makes it open again.
     */
    const serve = (list: ReturnType<typeof fresh>, index: number, reopen = false) => {
      let reads = 0;
      return fakeFetch((call) => {
        reads += 1;
        if (reads === 2) {
          const [changed] = list.splice(index, 1);
          list.unshift({
            ...changed!,
            updated_at: "2026-12-05T00:00:00Z",
            ...(reopen ? { state: "open" } : {}),
          });
        }
        const query = new URL(call.url).searchParams;
        const state = query.get("state");
        const page = Number(query.get("page"));
        const shown = list.filter((pull) => state === "all" || pull.state === state);
        return { body: shown.slice((page - 1) * 100, page * 100) };
      });
    };
    const pages = (calls: { url: string }[]) =>
      calls.map((call) => new URL(call.url).searchParams.get("page"));

    // Number 5, on page 1, is reopened. In the list of closed ones it would leave, and merged
    // number 101 would move up to page 1 unseen. In the list of all of them it stays, and
    // moves up within page 1: nothing crosses to page 2, so nothing is missed.
    const reopened = fresh();
    const first = serve(reopened, 4, true);
    const quiet = await repoWith(first.fetchImpl).mergedPulls(since);
    expect(first.calls.every((call) => call.url.includes("state=all"))).toBe(true);
    expect(pages(first.calls)).toEqual(["1", "2"]);
    expect(quiet.more).toBe(false);
    expect(quiet.pulls.map((pull) => pull.number).sort((a, b) => a - b)).toEqual(mergedIn(reopened));
    expect(quiet.pulls.some((pull) => pull.number === 101)).toBe(true);

    // Number 121, on page 2, changes and goes to the top: number 100 shows again on page 2, and
    // number 121 would be missed. The reading starts over, and finds it.
    const moved = fresh();
    const second = serve(moved, 120);
    const read = await repoWith(second.fetchImpl).mergedPulls(since);
    expect(pages(second.calls)).toEqual(["1", "2", "1", "2"]);
    expect(read.more).toBe(false);
    expect(read.pulls.map((pull) => pull.number).sort((a, b) => a - b)).toEqual(mergedIn(moved));
    expect(read.pulls.some((pull) => pull.number === 121)).toBe(true);
  });

  it("lists a branch's files, and reads one", async () => {
    const tree = fakeFetch(() => ({
      body: {
        tree: [
          { path: ".github/workflows/test.yml", type: "blob" },
          { path: ".github", type: "tree" },
          { path: "CLAUDE.md", type: "blob" },
        ],
        truncated: false,
      },
    }));
    expect(await repoWith(tree.fetchImpl).tree("main")).toEqual({
      paths: [".github/workflows/test.yml", "CLAUDE.md"],
      truncated: false,
    });
    expect(tree.calls[0]!.url).toBe(`${REPO}/git/trees/main?recursive=1`);

    const file = fakeFetch(() => ({ text: "on: [pull_request]\n" }));
    expect(await repoWith(file.fetchImpl).fileText(".github/workflows/test.yml", "main")).toBe("on: [pull_request]\n");
    expect(file.calls[0]!.url).toBe(`${REPO}/contents/.github/workflows/test.yml?ref=main`);
    expect(file.calls[0]!.headers.accept).toBe("application/vnd.github.raw+json");

    const missing = fakeFetch(() => ({ status: 404, body: { message: "Not Found" } }));
    expect(await repoWith(missing.fetchImpl).fileText("CLAUDE.md", "main")).toBeNull();
    const down = fakeFetch(() => ({ status: 502, text: "Bad Gateway" }));
    expect((await failure(repoWith(down.fetchImpl).fileText("CLAUDE.md", "main"))).status).toBe(502);
  });
});

describe("Autopilot's bucket", () => {
  /** An S3 that answers as the bucket does for the control function's role. */
  function bucket(objects: Record<string, string>, { listRefused = false } = {}) {
    const sent: string[] = [];
    const denied = () =>
      Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    const s3 = {
      send: async (command: unknown) => {
        if (command instanceof GetObjectCommand) {
          const key = command.input.Key ?? "";
          sent.push(`get ${key}`);
          // Without leave to list the whole bucket, S3 says "denied" for a key that is not there.
          if (!(key in objects)) throw denied();
          const text = objects[key]!;
          return { ContentLength: text.length, Body: { transformToString: async () => text } };
        }
        if (command instanceof ListObjectsV2Command) {
          const prefix = command.input.Prefix ?? "";
          sent.push(`list ${prefix}`);
          if (listRefused) throw denied();
          const keys = Object.keys(objects).filter((key) => key.startsWith(prefix)).sort();
          return { Contents: keys.slice(0, command.input.MaxKeys ?? 1000).map((Key) => ({ Key })) };
        }
        throw new Error("not expected");
      },
    };
    return { store: new ObjectStore("bucket", s3 as unknown as S3Client), sent };
  }

  it("reads a setting that is there", async () => {
    const { store, sent } = bucket({ "config/pause.json": '{"paused":true}' });
    expect(await store.getJson("config/pause.json")).toEqual({ paused: true });
    expect(sent).toEqual(["get config/pause.json"]);
  });

  it("reads a setting that was never saved as nothing, though S3 says the read was denied", async () => {
    const { store, sent } = bucket({ "config/pause.json.old": "{}" });
    expect(await store.getJson("config/pause.json")).toBeNull();
    expect(sent).toEqual(["get config/pause.json", "list config/pause.json"]);
  });

  it("fails when the read was really refused, or the listing was too", async () => {
    const listed = bucket({ "config/pause.json": "{}" });
    // A key that is listed but cannot be read was refused: the read fails.
    const denyGet = {
      send: async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: "config/pause.json" }] };
        throw Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
      },
    };
    await expect(
      new ObjectStore("bucket", denyGet as unknown as S3Client).getJson("config/pause.json"),
    ).rejects.toThrow("Access Denied");
    await expect(bucket({}, { listRefused: true }).store.getJson("config/pause.json")).rejects.toThrow(
      "Access Denied",
    );
    expect(await listed.store.getJson("config/pause.json")).toEqual({});
  });

  it("touches only its three folders", async () => {
    const { store } = bucket({});
    await expect(store.getJson("secrets/x.json")).rejects.toThrow("Not a key Autopilot uses");
    await expect(store.getJson("config/../x.json")).rejects.toThrow("Not a key Autopilot uses");
    // A name from outside goes into a key as bucketKeyPart makes it, never percent-encoded.
    await expect(store.putJson("config/security/pulls/branches/acme/shop/autopilot%2Feng-9.json", {})).rejects.toThrow("Not a key Autopilot uses");
    await expect(store.getJsonTagged("config/security/pulls/branches/acme/shop/autopilot%2Feng-9.json")).rejects.toThrow("Not a key Autopilot uses");
  });

  it("signs a screenshot's upload for exactly its size and type, and its download as a PNG", async () => {
    // Signing is done here, with made-up credentials: nothing is sent.
    const s3 = new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "x".repeat(40) } });
    const store = new ObjectStore("autopilot-bucket", s3);
    const key = "transcripts/screenshots/0123456789ab/1.png";
    const put = new URL(await store.uploadUrl(key, "image/png", 300, { bytes: 20_663 }));
    expect(put.origin).toBe("https://autopilot-bucket.s3.us-east-1.amazonaws.com");
    expect(put.pathname).toBe(`/${key}`);
    // S3 turns down an upload whose length or type differs from what was signed.
    expect(put.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(put.searchParams.get("X-Amz-Expires")).toBe("300");
    // A transcript's address signs neither, as before.
    const transcript = new URL(await store.uploadUrl("transcripts/0123456789ab.jsonl", "application/x-ndjson", 300));
    expect(transcript.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    const get = new URL(await store.downloadUrl(key, 900, { contentType: "image/png" }));
    expect(get.searchParams.get("response-content-type")).toBe("image/png");
    expect(get.searchParams.get("X-Amz-Expires")).toBe("900");
    await expect(store.uploadUrl(key, "image/png", 300, { bytes: 0 })).rejects.toThrow("Not a size to sign");
    await expect(store.uploadUrl("screenshots/1.png", "image/png", 300, { bytes: 1 })).rejects.toThrow("Not a key Autopilot uses");
  });
});

describe("Autopilot's bucket, written with a condition", () => {
  /** An S3 that keeps an ETag for each object and holds a conditional write to it. */
  function tagged() {
    const objects = new Map<string, { text: string; etag: string }>();
    const puts: Record<string, unknown>[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    let version = 0;
    const failed = (name: string, status: number) =>
      Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    /** `lost`: the next write lands, but its answer is lost; the SDK sends it again, and S3 answers that one with `lost`. */
    const state = { conflict: false, broken: false, lost: null as null | 409 | 412 };
    const s3 = {
      send: async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
        signals.push(options?.abortSignal);
        if (command instanceof GetObjectCommand) {
          const kept = objects.get(command.input.Key ?? "");
          if (!kept) throw failed("NoSuchKey", 404);
          return { ContentLength: kept.text.length, ETag: kept.etag, Body: { transformToString: async () => kept.text } };
        }
        if (command instanceof PutObjectCommand) {
          const { Key, Body, IfMatch, IfNoneMatch } = command.input;
          puts.push({ Key, IfMatch, IfNoneMatch });
          if (state.broken) throw failed("InternalError", 500);
          if (state.conflict) throw failed("ConditionalRequestConflict", 409);
          const kept = objects.get(Key ?? "");
          if (IfNoneMatch === "*" && kept) throw failed("PreconditionFailed", 412);
          // As S3 answers: If-Match with nothing at the key is 404, not 412.
          if (IfMatch !== undefined && !kept) throw failed("NoSuchKey", 404);
          if (IfMatch !== undefined && kept?.etag !== IfMatch) throw failed("PreconditionFailed", 412);
          const etag = `"v${++version}"`;
          objects.set(Key ?? "", { text: String(Body), etag });
          if (state.lost === 412) throw failed("PreconditionFailed", 412);
          if (state.lost === 409) throw failed("ConditionalRequestConflict", 409);
          return { ETag: etag };
        }
        throw new Error("not expected");
      },
    };
    return { store: new ObjectStore("bucket", s3 as unknown as S3Client), objects, puts, state, signals };
  }

  it("creates an object only when nothing is there", async () => {
    const { store, puts } = tagged();
    expect(await store.getJsonTagged("config/mcp.lock")).toBeNull();
    const etag = await store.putJsonIf("config/mcp.lock", { owner: "a" }, { ifNoneMatch: "*" });
    expect(etag).toBe('"v1"');
    expect(await store.putJsonIf("config/mcp.lock", { owner: "b" }, { ifNoneMatch: "*" })).toBeNull();
    expect(await store.getJsonTagged("config/mcp.lock")).toEqual({ value: { owner: "a" }, etag: '"v1"' });
    expect(puts).toEqual([
      { Key: "config/mcp.lock", IfMatch: undefined, IfNoneMatch: "*" },
      { Key: "config/mcp.lock", IfMatch: undefined, IfNoneMatch: "*" },
    ]);
  });

  it("overwrites an object only when it is still the version read", async () => {
    const { store, puts } = tagged();
    const first = await store.putJsonIf("config/mcp.lock", { owner: "a" }, { ifNoneMatch: "*" });
    const second = await store.putJsonIf("config/mcp.lock", { owner: "b" }, { ifMatch: first ?? "" });
    expect(second).toBe('"v2"');
    // The version read first is gone: a write that expects it changes nothing.
    expect(await store.putJsonIf("config/mcp.lock", { owner: "c" }, { ifMatch: first ?? "" })).toBeNull();
    expect((await store.getJsonTagged("config/mcp.lock"))?.value).toEqual({ owner: "b" });
    expect(puts.at(-1)).toEqual({ Key: "config/mcp.lock", IfMatch: '"v1"', IfNoneMatch: undefined });
  });

  it("writes nothing over a version of a key that has nothing at it", async () => {
    const { store, objects } = tagged();
    expect(await store.putJsonIf("config/mcp.json", { v: 1 }, { ifMatch: '"v7"' })).toBeNull();
    expect(objects.size).toBe(0);
  });

  it("stops each request when it is asked to", async () => {
    const { store, signals } = tagged();
    const signal = new AbortController().signal;
    await store.getJsonTagged("config/mcp.json", { signal });
    await store.putJsonIf("config/mcp.json", {}, { ifNoneMatch: "*" }, { signal });
    expect(signals).toEqual([signal, signal]);
  });

  it("counts a write as done when S3 turned down the SDK's resend of it after it landed", async () => {
    const { store, state, objects, signals } = tagged();
    const signal = new AbortController().signal;
    state.lost = 412;
    // Created, then the answer lost: what is there is exactly what was written, with its ETag.
    expect(await store.putJsonIf("config/mcp.lock", { owner: "a" }, { ifNoneMatch: "*" }, { signal })).toBe('"v1"');
    // The key was read to see so, with the same signal.
    expect(signals).toEqual([signal, signal]);
    expect(await store.putJsonIf("config/mcp.lock", { owner: "a", until: 1 }, { ifMatch: '"v1"' })).toBe('"v2"');
    state.lost = 409;
    expect(await store.putJsonIf("config/mcp.lock", { owner: "a", until: 2 }, { ifMatch: '"v2"' })).toBe('"v3"');
    expect(objects.get("config/mcp.lock")).toEqual({ text: '{"owner":"a","until":2}', etag: '"v3"' });
    // What another writer put there is not this write's: it was not written.
    state.lost = null;
    expect(await store.putJsonIf("config/mcp.lock", { owner: "b" }, { ifMatch: '"v1"' })).toBeNull();
    expect(await store.putJsonIf("config/mcp.lock", { owner: "b" }, { ifNoneMatch: "*" })).toBeNull();
  });

  it("reads a write turned down back up to what its readers read, past the usual 1 MB", async () => {
    const { store } = tagged();
    const large = { v: 1, text: "x".repeat(1_200_000) };
    expect(await store.putJsonIf("config/skills/copies/a.json", large, { ifNoneMatch: "*" })).toBe('"v1"');
    // The same again: S3 turns it down, and what is there is exactly it.
    expect(await store.putJsonIf("config/skills/copies/a.json", large, { ifNoneMatch: "*" }, { maxBytes: 1_600_000 })).toBe('"v1"');
    await expect(store.putJsonIf("config/skills/copies/a.json", large, { ifNoneMatch: "*" })).rejects.toThrow("larger than Autopilot reads");
  });

  it("writes nothing while another conditional write is under way, and throws what else S3 says", async () => {
    const { store, state, objects } = tagged();
    state.conflict = true;
    expect(await store.putJsonIf("config/mcp.lock", {}, { ifNoneMatch: "*" })).toBeNull();
    expect(objects.size).toBe(0);
    state.conflict = false;
    state.broken = true;
    await expect(store.putJsonIf("config/mcp.lock", {}, { ifNoneMatch: "*" })).rejects.toThrow("InternalError");
    await expect(store.putJsonIf("secrets/x.json", {}, { ifNoneMatch: "*" })).rejects.toThrow("Not a key Autopilot uses");
  });
});
