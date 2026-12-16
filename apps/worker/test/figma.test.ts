/**
 * Figma through its REST API: the tool a run's gate serves for it, and the tool test's check of
 * its token. Figma here is a stand-in fetch: nothing leaves the machine.
 */
import { afterEach, describe, expect, it } from "vitest";
import { FIGMA_TOOL, figmaFrame, parseFigmaLink, scaleFor, testFigma, tokensOf, type FigmaCall } from "../src/figma";
import { McpGate, type GateServer } from "../src/mcp";
import type { FetchLike } from "../src/public-fetch";

const TOKEN = "figd_test_0123456789abcdefghij";
const KEY = "AbCdEfGhIjKlMnOp";
const LINK = `https://www.figma.com/design/${KEY}/Acme-App?node-id=12-34&t=share1`;
const PICTURE_AT = "https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really a picture")]);

const solid = (r: number, g: number, b: number, a = 1) => [{ type: "SOLID", color: { r, g, b, a } }];

const NODE = {
  id: "12:34",
  name: "Sign in",
  type: "FRAME",
  absoluteBoundingBox: { x: 100, y: 200, width: 390, height: 844 },
  layoutMode: "VERTICAL",
  itemSpacing: 16,
  paddingTop: 24,
  paddingRight: 20,
  paddingBottom: 24,
  paddingLeft: 20,
  fills: solid(1, 1, 1),
  children: [
    {
      id: "12:35",
      name: "Title",
      type: "TEXT",
      absoluteBoundingBox: { x: 120, y: 224, width: 350, height: 32 },
      characters: "Welcome back",
      style: { fontFamily: "Inter", fontWeight: 600, fontSize: 24, lineHeightPx: 32, textAlignHorizontal: "LEFT" },
      fills: solid(0.1, 0.1, 0.1),
    },
    { id: "12:36", name: "Old banner", type: "FRAME", visible: false, absoluteBoundingBox: { x: 100, y: 200, width: 390, height: 60 } },
    {
      id: "12:37",
      name: "Button",
      type: "INSTANCE",
      componentId: "5:1",
      absoluteBoundingBox: { x: 120, y: 900, width: 350, height: 48 },
      cornerRadius: 12,
      fills: solid(0.4, 0.2, 0.9),
      effects: [{ type: "DROP_SHADOW", visible: true, radius: 8, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.25 } }],
      layoutSizingHorizontal: "FILL",
      layoutSizingVertical: "FIXED",
    },
  ],
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

interface Asked {
  url: string;
  headers: Headers;
}

/** Figma as a fetch: the API's answers by path, and the picture where Figma says it is. */
function figma(answer: (url: URL) => Response = standard) {
  const asked: Asked[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    asked.push({ url, headers: new Headers(init?.headers) });
    return answer(new URL(url));
  };
  return { fetchImpl, asked };
}

function standard(url: URL, node: object = NODE): Response {
  if (url.href.startsWith(PICTURE_AT)) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  if (url.pathname === `/v1/files/${KEY}/nodes`) {
    return json(200, { name: "Acme App", nodes: { "12:34": { document: node, components: { "5:1": { name: "Button/Primary" } } } } });
  }
  if (url.pathname === `/v1/images/${KEY}`) return json(200, { err: null, images: { "12:34": PICTURE_AT } });
  if (url.pathname === `/v1/files/${KEY}`) {
    return json(200, {
      name: "Acme App",
      document: {
        id: "0:0",
        children: [
          {
            id: "1:1",
            name: "Screens",
            type: "CANVAS",
            children: [NODE, { id: "12:99", name: "Draft", type: "FRAME", visible: false }],
          },
        ],
      },
    });
  }
  return json(404, { status: 404, err: "Not found" });
}

const callWith = (fetchImpl: FetchLike): FigmaCall => ({ token: TOKEN, fetchImpl, clean: (text) => text });
const textOf = (result: { content: { type: string; text?: string }[] }) => result.content[0]?.text ?? "";

describe("a Figma link", () => {
  it("names a file and a node, however Figma wrote it", () => {
    expect(parseFigmaLink(LINK)).toEqual({ fileKey: KEY, nodeId: "12:34" });
    expect(parseFigmaLink(`https://figma.com/file/${KEY}/Old?node-id=12%3A34`)).toEqual({ fileKey: KEY, nodeId: "12:34" });
    expect(parseFigmaLink(`https://www.figma.com/proto/${KEY}/Flow?node-id=1-2&starting-point-node-id=1-2`)).toEqual({
      fileKey: KEY,
      nodeId: "1:2",
    });
    // A branch's link names the branch's own file.
    expect(parseFigmaLink(`https://www.figma.com/design/${KEY}/branch/ZyXwVuTsRqPoNm/App?node-id=3-4`)).toEqual({
      fileKey: "ZyXwVuTsRqPoNm",
      nodeId: "3:4",
    });
    expect(parseFigmaLink(`https://www.figma.com/design/${KEY}/App`)).toEqual({ fileKey: KEY, nodeId: null });
  });

  it("is not one on another host, without https, or with a node id that is not one", () => {
    for (const link of [
      `https://figma.com.example.com/design/${KEY}/App?node-id=1-2`,
      `http://www.figma.com/design/${KEY}/App?node-id=1-2`,
      `https://www.figma.com/design/${KEY}/App?node-id=1-2%20or%20more`,
      "https://www.figma.com/design/short/App",
      "https://www.figma.com/community/plugin/123",
      "not a link",
    ]) {
      expect(parseFigmaLink(link), link).toBeNull();
    }
  });

  it("is drawn no larger than Claude sees, and at most twice its size", () => {
    expect(scaleFor({ width: 390, height: 844 })).toBe(1.85);
    expect(scaleFor({ width: 24, height: 24 })).toBe(2);
    expect(scaleFor({ width: 1440, height: 10_000 })).toBe(0.15);
  });
});

describe("the figma_frame tool", () => {
  it("shows a frame: its layers in short, and a picture fetched without the token", async () => {
    const stand = figma();
    const result = await figmaFrame({ url: LINK }, callWith(stand.fetchImpl));
    expect(result.isError).toBeUndefined();

    expect(stand.asked.map((one) => one.url)).toEqual([
      `https://api.figma.com/v1/files/${KEY}/nodes?ids=12%3A34`,
      `https://api.figma.com/v1/images/${KEY}?ids=12%3A34&format=png&scale=1.85`,
      PICTURE_AT,
    ]);
    // The token goes to Figma's API alone, and only as Figma asks for a personal one.
    expect(stand.asked.slice(0, 2).every((one) => one.headers.get("x-figma-token") === TOKEN)).toBe(true);
    expect(stand.asked.every((one) => one.headers.get("authorization") === null)).toBe(true);
    expect(stand.asked[2]?.headers.get("x-figma-token")).toBeNull();

    const text = textOf(result);
    expect(text).toContain(`Figma file "Acme App" (key ${KEY}), node 12:34: "Sign in", FRAME, 390 × 844. A picture of it follows, drawn at 1.85x.`);
    expect(text).toContain("1 hidden layer is left out.");
    const layers = JSON.parse(text.slice(text.indexOf("{")));
    expect(layers).toEqual({
      id: "12:34",
      name: "Sign in",
      type: "FRAME",
      x: 0,
      y: 0,
      w: 390,
      h: 844,
      layout: { mode: "column", gap: 16, padding: [24, 20, 24, 20] },
      fill: "#FFFFFF",
      children: [
        {
          id: "12:35",
          name: "Title",
          type: "TEXT",
          x: 20,
          y: 24,
          w: 350,
          h: 32,
          fill: "#1A1A1A",
          text: "Welcome back",
          font: { family: "Inter", weight: 600, size: 24, lineHeight: 32 },
        },
        {
          id: "12:37",
          name: "Button",
          type: "INSTANCE",
          x: 20,
          y: 700,
          w: 350,
          h: 48,
          component: "Button/Primary",
          sizing: "fill fixed",
          fill: "#6633E6",
          radius: 12,
          effects: ["shadow 0 2 8 #00000040"],
        },
      ],
    });
    expect(result.content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
  });

  it("takes a file key and a node id, as an earlier answer gives them", async () => {
    const stand = figma();
    await figmaFrame({ fileKey: KEY, nodeId: "12-34" }, callWith(stand.fetchImpl));
    expect(stand.asked[0]?.url).toBe(`https://api.figma.com/v1/files/${KEY}/nodes?ids=12%3A34`);
  });

  it("lists a file's pages and frames for a link that names no node", async () => {
    const stand = figma();
    const result = await figmaFrame({ url: `https://www.figma.com/design/${KEY}/App` }, callWith(stand.fetchImpl));
    expect(stand.asked.map((one) => one.url)).toEqual([`https://api.figma.com/v1/files/${KEY}?depth=2`]);
    const text = textOf(result);
    expect(text).toContain(`Call ${FIGMA_TOOL} with fileKey ${KEY} and a frame's id to see it.`);
    expect(JSON.parse(text.slice(text.indexOf("[")))).toEqual([
      { page: "Screens", id: "1:1", frames: [{ id: "12:34", name: "Sign in", type: "FRAME", w: 390, h: 844 }] },
    ]);
  });

  it("describes as many layers as fit, and says how to see the rest", async () => {
    const rows = Array.from({ length: 900 }, (_, i) => ({
      id: `20:${i}`,
      name: `Row ${i}`,
      type: "TEXT",
      characters: `Line ${i}`,
      absoluteBoundingBox: { x: 100, y: 200 + i, width: 10, height: 1 },
    }));
    const stand = figma((url) => standard(url, { ...NODE, children: rows }));
    const text = textOf(await figmaFrame({ url: LINK }, callWith(stand.fetchImpl)));
    expect(text).toMatch(/\d+ layers are not described \(counted as "more"\): call figma_frame with fileKey AbCdEfGhIjKlMnOp and a layer's id/);
    const json = text.slice(text.indexOf("{"));
    expect(tokensOf(json)).toBeLessThanOrEqual(20_000);
    const layers = JSON.parse(json);
    expect(layers.children.length + layers.more).toBe(900);
  });

  it("keeps text that costs more tokens within the budget too, and never cuts the JSON", async () => {
    // The bound is the text's UTF-8 bytes: no token stands for less than one.
    expect(tokensOf("a\u00e9\u753b\u{1f600}")).toBe(1 + 2 + 3 + 4);
    // Characters other than ASCII cost more than one token each.
    const rows = Array.from({ length: 300 }, (_, i) => ({
      id: `30:${i}`,
      name: "画面".repeat(100),
      type: "TEXT",
      characters: "ようこそ".repeat(250),
      absoluteBoundingBox: { x: 100, y: 200 + i, width: 10, height: 1 },
    }));
    const stand = figma((url) => standard(url, { ...NODE, children: rows }));
    const text = textOf(await figmaFrame({ url: LINK }, callWith(stand.fetchImpl)));
    const json = text.slice(text.indexOf("{"));
    expect(tokensOf(json)).toBeLessThanOrEqual(20_000);
    const layers = JSON.parse(json);
    expect(layers.children.length).toBeGreaterThan(0);
    expect(layers.children.length + layers.more).toBe(300);
  });

  it("lists at most a few of a layer's many fills and effects", async () => {
    const fills = Array.from({ length: 5_000 }, () => solid(0, 0, 0)[0]);
    const effects = Array.from({ length: 50 }, () => ({ type: "LAYER_BLUR", radius: 2 }));
    const stand = figma((url) => standard(url, { ...NODE, fills, effects, children: [] }));
    const text = textOf(await figmaFrame({ url: LINK }, callWith(stand.fetchImpl)));
    const layers = JSON.parse(text.slice(text.indexOf("{")));
    expect(layers.fills).toEqual([...Array(8).fill("#000000"), "4992 more"]);
    expect(layers.effects).toEqual([...Array(8).fill("layer blur 2"), "42 more"]);
  });

  it("lists a large file's frames within the budget, and says how many are left out", async () => {
    const frames = Array.from({ length: 300 }, (_, i) => ({ id: `40:${i}`, name: "設定画面".repeat(50), type: "FRAME" }));
    const pages = Array.from({ length: 3 }, (_, i) => ({ id: `1:${i}`, name: `Page ${i}`, type: "CANVAS", children: frames }));
    const stand = figma((url) =>
      url.pathname === `/v1/files/${KEY}` ? json(200, { name: "Big", document: { id: "0:0", children: pages } }) : standard(url),
    );
    const text = textOf(await figmaFrame({ url: `https://www.figma.com/design/${KEY}/App` }, callWith(stand.fetchImpl)));
    const list = text.slice(text.indexOf("["));
    expect(tokensOf(list)).toBeLessThanOrEqual(20_000);
    const listed = (JSON.parse(list) as { frames: unknown[] }[]).reduce((sum, page) => sum + page.frames.length, 0);
    expect(listed).toBeGreaterThan(0);
    expect(text).toContain(`${900 - listed} more frames are not listed.`);
  });

  it("still describes a frame Figma could not draw", async () => {
    const stand = figma((url) =>
      url.pathname.startsWith("/v1/images/") ? json(200, { err: "Render timeout", images: {} }) : standard(url),
    );
    const result = await figmaFrame({ url: LINK }, callWith(stand.fetchImpl));
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(textOf(result)).toContain("No picture: Figma could not draw it: Render timeout");
  });

  it("draws a picture too large to pass on again at half the scale", async () => {
    const huge = Buffer.concat([PNG, Buffer.alloc(3_600_000)]);
    const stand = figma((url) => {
      if (url.href.startsWith(PICTURE_AT)) {
        return new Response(url.search === "?large" ? huge : PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.pathname === `/v1/images/${KEY}`) {
        return json(200, { err: null, images: { "12:34": url.searchParams.get("scale") === "1.85" ? `${PICTURE_AT}?large` : PICTURE_AT } });
      }
      return standard(url);
    });
    const result = await figmaFrame({ url: LINK }, callWith(stand.fetchImpl));
    expect(stand.asked.map((one) => new URL(one.url).searchParams.get("scale")).filter((scale) => scale !== null)).toEqual(["1.85", "0.92"]);
    expect(textOf(result)).toContain("A picture of it follows, drawn at 0.92x.");
    expect(result.content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });
  });

  it("refuses a picture that is not a PNG", async () => {
    const stand = figma((url) => (url.href.startsWith(PICTURE_AT) ? new Response("<html></html>") : standard(url)));
    const result = await figmaFrame({ url: LINK }, callWith(stand.fetchImpl));
    expect(result.content).toHaveLength(1);
    expect(textOf(result)).toContain("No picture: Figma's picture is not a PNG.");
  });

  it("tells Claude what went wrong, in words it can act on", async () => {
    const cases: [Response, string][] = [
      [json(403, { status: 403, err: "Invalid token" }), "Figma refused the token: it is wrong, or it has expired."],
      [json(403, { status: 403, err: "Invalid scope(s): file_content:read" }), "Figma took the token, but it lacks a scope this needs"],
      [json(404, { status: 404, err: "Not found" }), "Figma would not open it (404). The file may not exist"],
      // Figma's 403 is a token it does not take, unless it names something else.
      [new Response("", { status: 403 }), "Figma refused the token: it is wrong, or it has expired."],
      [json(403, { status: 403, err: "Forbidden" }), "Figma refused the token: it is wrong, or it has expired."],
      [json(403, { status: 403, err: "Insufficient file permissions" }), "Figma refused it (403: Insufficient file permissions)."],
      // 401 is the token, whatever words come with it.
      [json(401, { status: 401, err: "Invalid scope(s): file_content:read" }), "Figma refused the token: it is wrong, or it has expired."],
      [json(429, { status: 429, err: "Rate limit exceeded" }, { "retry-after": "30" }), "Figma is limiting requests (429). Try again in 30 seconds."],
      [json(500, { error: true, status: 500, message: "Internal error" }), "Figma's API failed (500)."],
    ];
    for (const [answer, said] of cases) {
      const result = await figmaFrame({ url: LINK }, callWith(figma(() => answer.clone()).fetchImpl));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(said);
    }
    const gone = figma((url) => (url.pathname.endsWith("/nodes") ? json(200, { name: "App", nodes: { "12:34": null } }) : standard(url)));
    expect(textOf(await figmaFrame({ url: LINK }, callWith(gone.fetchImpl)))).toContain("The file has no node 12:34");
  });

  it("asks for what it needs when it is given something else", async () => {
    const stand = figma();
    for (const [args, said] of [
      [{}, "Give the design's figma.com link as url, or its fileKey and a nodeId."],
      [{ url: "https://example.com/design/x" }, "url is not a link to a Figma file."],
      [{ fileKey: "no!" }, "fileKey is not a Figma file key"],
      [{ fileKey: KEY, nodeId: "12 34" }, "nodeId is not a Figma node id"],
    ] as const) {
      const result = await figmaFrame(args, callWith(stand.fetchImpl));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(said);
    }
    expect(stand.asked).toEqual([]);
  });
});

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

describe("Figma in a run's gate", () => {
  const FIGMA: GateServer = { id: "figma", url: "https://api.figma.com/", token: TOKEN, tokenFor: "https://api.figma.com", access: "read" };

  async function gateFor(server: GateServer, fetchImpl: FetchLike) {
    const gate = new McpGate([server], { fetchImpl, port: 0 });
    await gate.open();
    closing.push(() => gate.close());
    return gate.address(server.id);
  }

  const post = async (address: string, message: unknown) => {
    const response = await fetch(address, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
    });
    const text = await response.text();
    return { status: response.status, type: response.headers.get("content-type"), text };
  };
  const rpc = (id: number, method: string, params: object = {}) => ({ jsonrpc: "2.0", id, method, params });

  it("answers Claude Code as an MCP server, with one read-only tool", async () => {
    const stand = figma();
    const address = await gateFor(FIGMA, stand.fetchImpl);

    const init = await post(address, rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code" } }));
    expect(init.status).toBe(200);
    expect(init.type).toBe("application/json");
    expect(JSON.parse(init.text)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "autopilot-figma" } },
    });
    // A version it does not know is answered with its own.
    const older = JSON.parse((await post(address, rpc(2, "initialize", { protocolVersion: "2023-01-01" }))).text);
    expect(older.result.protocolVersion).toBe("2025-06-18");

    expect((await post(address, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    const listed = JSON.parse((await post(address, rpc(3, "tools/list"))).text);
    expect(listed.result.tools.map((tool: { name: string; annotations: { readOnlyHint: boolean } }) => [tool.name, tool.annotations.readOnlyHint])).toEqual([
      ["figma_frame", true],
    ]);

    const called = JSON.parse((await post(address, rpc(4, "tools/call", { name: "figma_frame", arguments: { url: LINK } }))).text);
    expect(called.result.content.map((part: { type: string }) => part.type)).toEqual(["text", "image"]);
    expect(stand.asked.filter((one) => one.headers.get("x-figma-token") === TOKEN).map((one) => new URL(one.url).host)).toEqual([
      "api.figma.com",
      "api.figma.com",
    ]);

    expect(JSON.parse((await post(address, rpc(5, "tools/call", { name: "delete_file" }))).text).error.code).toBe(-32602);
    expect(JSON.parse((await post(address, rpc(6, "resources/list"))).text).error.code).toBe(-32601);
    expect(JSON.parse((await post(address, rpc(7, "ping"))).text)).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect((await fetch(address)).status).toBe(405);
  });

  it("answers what is not a JSON-RPC request with an error, never with silence", async () => {
    const address = await gateFor(FIGMA, figma().fetchImpl);
    const raw = async (body: string) => {
      const response = await fetch(address, { method: "POST", headers: { "content-type": "application/json" }, body });
      return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
    };
    const invalid = { jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.stringContaining("Invalid Request") } };

    const unparsed = await raw("{not json");
    expect(unparsed.status).toBe(400);
    expect(unparsed.type).toBe("application/json");
    expect(JSON.parse(unparsed.body)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: expect.stringContaining("Parse error") } });

    for (const body of [
      "[]",
      "7",
      JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
      JSON.stringify({ id: 1, method: "ping" }),
      // Params are an object or a list.
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: 7 }),
      // An answer has exactly one of a result and an error, an error has a code and words, and an answer has an id.
      JSON.stringify({ jsonrpc: "2.0", id: 9, result: {}, error: { code: -1, message: "x" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 9, error: { message: "no code" } }),
      JSON.stringify({ jsonrpc: "2.0", id: null, result: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 9 }),
    ]) {
      const answer = await raw(body);
      expect(answer.status, body).toBe(400);
      expect(JSON.parse(answer.body), body).toEqual(invalid);
    }

    // A batch gets an answer for each request in it, and an error for each member that is not one.
    const mixed = await raw(JSON.stringify([rpc(1, "ping"), 7, { jsonrpc: "2.0", method: "notifications/initialized" }]));
    expect(mixed.status).toBe(200);
    expect(JSON.parse(mixed.body)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, invalid]);

    // Notifications and Claude Code's own answers need none.
    const quiet = await raw(JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 9, result: {} }]));
    expect(quiet.status).toBe(202);
    expect((await raw(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))).status).toBe(202);
    expect((await raw(JSON.stringify({ jsonrpc: "2.0", id: 9, error: { code: -32601, message: "no" } }))).status).toBe(202);
  });

  it("cleans what Figma says of the token before Claude reads it", async () => {
    const named = { ...NODE, name: `Copy of ${TOKEN}` };
    const address = await gateFor(FIGMA, figma((url) => standard(url, named)).fetchImpl);
    const called = await post(address, rpc(1, "tools/call", { name: "figma_frame", arguments: { url: LINK } }));
    expect(called.text).not.toContain(TOKEN);
    expect(called.text).toContain("Copy of [redacted]");
  });

  it("sends the token nowhere when it was saved for another address", async () => {
    const stand = figma();
    const address = await gateFor({ ...FIGMA, tokenFor: "https://mcp.figma.com" }, stand.fetchImpl);
    const called = await post(address, rpc(1, "tools/call", { name: "figma_frame", arguments: { url: LINK } }));
    expect(called.status).toBe(502);
    expect(stand.asked).toEqual([]);
  });

  it("says so when the run was given no token for Figma", async () => {
    const stand = figma();
    const address = await gateFor({ ...FIGMA, token: null, tokenFor: null }, stand.fetchImpl);
    const called = JSON.parse((await post(address, rpc(1, "tools/call", { name: "figma_frame", arguments: { url: LINK } }))).text);
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0].text).toContain("This run has no Figma token");
    expect(stand.asked).toEqual([]);
  });
});

describe("the test of Figma's token", () => {
  const design = { url: LINK, ticket: "ENG-603" };
  const tried = (answer: (url: URL) => Response, given: typeof design | null = design, token: string | null = TOKEN) => {
    const stand = figma(answer);
    return { stand, result: testFigma(token, { fetchImpl: stand.fetchImpl, timeoutMs: 10_000, design: given }) };
  };

  it("opens the design an open ticket links, as a run would", async () => {
    const { stand, result } = tried(standard);
    expect(await result).toEqual({
      ok: true,
      detail: "Figma's API took the token and opened the design ENG-603 links. Claude may use figma_frame, which only reads.",
    });
    expect(stand.asked.map((one) => one.url)).toEqual([`https://api.figma.com/v1/files/${KEY}/nodes?ids=12%3A34&depth=1`]);
    expect(stand.asked[0]?.headers.get("x-figma-token")).toBe(TOKEN);
  });

  it("says why the token or the design was refused", async () => {
    const refused = await tried(() => json(403, { status: 403, err: "Invalid token" })).result;
    expect(refused).toEqual({
      ok: false,
      detail:
        "Figma refused the token: it is wrong, or it has expired. Make a new personal access token in Figma (Settings, Security) and save it for Figma in Autopilot's Settings.",
    });
    const scope = await tried(() => json(403, { status: 403, err: "Invalid scope(s): current_user:read" })).result;
    expect(scope.detail).toBe(
      "Figma took the token, but it lacks a scope this needs (Invalid scope(s): current_user:read). Make a token with File content set to read-only, and save it here.",
    );
    const unseen = await tried(() => json(404, { status: 404, err: "Not found" })).result;
    expect(unseen).toEqual({
      ok: false,
      detail:
        "The design ENG-603 links could not be opened. Figma would not open it (404). The file may not exist, or the token's account cannot see it.",
    });
    const shut = await tried(() => json(403, { status: 403, err: "Insufficient file permissions" })).result;
    expect(shut.detail).toBe("The design ENG-603 links could not be opened. Figma refused it (403: Insufficient file permissions).");
    const bare = await tried(() => new Response("", { status: 403 })).result;
    expect(bare.detail).toContain("Figma refused the token");
  });

  it("without a design to try, asks for a file no one has, to see the token and its scope taken", async () => {
    const taken = tried(() => json(404, { status: 404, err: "Not found" }), null);
    expect(await taken.result).toEqual({
      ok: true,
      detail: "Figma's API took the token. No open ticket links a design yet, so it has not opened one. Claude may use figma_frame, which only reads.",
    });
    expect(taken.stand.asked.map((one) => one.url)).toEqual(["https://api.figma.com/v1/files/0000000000000000000000?depth=1"]);
    expect(taken.stand.asked[0]?.headers.get("x-figma-token")).toBe(TOKEN);
    // A token that cannot read files fails, whatever else it may do.
    const unscoped = tried(() => json(403, { status: 403, err: "Invalid scope(s): file_comments:read" }), null);
    expect(await unscoped.result).toEqual({
      ok: false,
      detail:
        "Figma took the token, but it lacks a scope this needs (Invalid scope(s): file_comments:read). Make a token with File content set to read-only, and save it here.",
    });
    const wrong = tried(() => json(401, { status: 401, err: "Invalid token" }), null);
    expect(await wrong.result).toMatchObject({ ok: false, detail: expect.stringContaining("Figma refused the token") });
    const busy = tried(() => json(429, { status: 429, err: "Rate limited" }), null);
    expect(await busy.result).toMatchObject({ ok: false, detail: expect.stringContaining("Figma is limiting requests (429)") });
    // Only "not there" passes: a refusal about the file says nothing of the scope.
    const shut = tried(() => json(403, { status: 403, err: "Insufficient file permissions" }), null);
    expect(await shut.result).toEqual({ ok: false, detail: "Figma refused it (403: Insufficient file permissions)." });
    // A file read says the token can read files.
    const read = tried(() => json(200, { name: "Somehow", document: { id: "0:0", children: [] } }), null);
    expect((await read.result).ok).toBe(true);
  });

  it("needs a token, and asks Figma nothing without one", async () => {
    const { stand, result } = tried(standard, design, null);
    expect(await result).toEqual({
      ok: false,
      detail: "Figma's API needs a personal access token. Edit the server, give it one, and test again.",
    });
    expect(stand.asked).toEqual([]);
  });
});
