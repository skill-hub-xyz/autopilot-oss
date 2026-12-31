// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { HeldWord, QueuePage, QueueTicket, TicketView, WaitCandidates } from "../src/api/types";
import { SendSeveral, nextSteps, sendEach, type SendingSeveral } from "../src/screens/development/SendSeveral";
import { HeldCard } from "../src/screens/held";
import { QueueCard } from "../src/screens/queue/Queue";
import { FIRST_COLUMN, layoutOf } from "../src/screens/queue/layout";
import { SendSheet } from "../src/screens/send/SendSheet";
import { HOUR, NOW, ago, resetBrowser, serve, shellData, signedIn, type Call, type Reply } from "./support";

/**
 * Tickets that start after others: Start after on the Send sheet, several sent at once, the Queue
 * with its actions, and a held ticket's words for both kinds of wait. Against a stand-in server.
 */

const LINEAR = "https://example.com/linear";

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

let calls: Call[] = [];

function server(routes: Record<string, Reply | Reply[] | ((call: Call) => Reply)> = {}) {
  calls = serve({ "GET /api/shell": { status: 200, body: shellData() }, ...routes });
}

/** Text as a person reads it: a ticket's key is kept whole with a hyphen that does not break. */
const plain = (text: string | null | undefined) => (text ?? "").replace(/\u2011/g, "-");

const posted = (url: string) => calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null") as unknown);

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  // The drawing measures its boxes to draw its lines; jsdom lays nothing out.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  signedIn();
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

const CANDIDATES: WaitCandidates = {
  tickets: [
    { key: "ENG-941", title: "Add an API to list, save and share views", repo: "backend", state: "Agent working" },
    { key: "ENG-942", title: "Save and share a view on the web", repo: "web", state: "Held", refused: "It starts after ENG-616 already." },
  ],
  generatedAt: ago(0),
};

describe("Start after, on the Send sheet", () => {
  const view: TicketView = {
    key: "ENG-616",
    title: "Open a shared view in the mobile app",
    description: "Done when a shared view opens.",
    url: `${LINEAR}/ENG-616`,
    repo: "mobile",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
  };

  it("sends the tickets ticked with the ticket, and says it waits in the Queue", async () => {
    server({
      "GET /api/tickets/ENG-616": { status: 200, body: view },
      "GET /api/repos/mobile/skills": { status: 200, body: { repo: "mobile", skills: [], generatedAt: ago(0) } },
      "GET /api/queue/candidates?for=ENG-616": { status: 200, body: CANDIDATES },
      "POST /api/send": { status: 200, body: { ok: true, waits: ["ENG-941"] } },
    });
    const started = vi.fn();
    render(<SendSheet ticketKey="ENG-616" onStarted={started} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Start after: nothing/ }));
    await settle();
    const picker = screen.getByRole("dialog", { name: "What ENG-616 starts after" });
    // One that would close a circle is there, greyed, with why.
    const refused = within(picker).getByRole("checkbox", { name: /ENG-942/ }) as HTMLInputElement;
    expect(refused.disabled).toBe(true);
    expect(picker.textContent).toContain("It starts after ENG-616 already.");
    fireEvent.click(within(picker).getByRole("checkbox", { name: /ENG-941/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "Done" }));
    expect(screen.getByText(/Waits for ENG-941 to merge, then starts by itself/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to the Queue" }));
    await settle();
    expect(posted("/api/send")).toEqual([expect.objectContaining({ ticket: "ENG-616", after: ["ENG-941"] })]);
    expect(started).toHaveBeenCalledWith(false);
  });

  it("says, in words, a circle the server refused", async () => {
    server({
      "GET /api/tickets/ENG-616": { status: 200, body: view },
      "GET /api/repos/mobile/skills": { status: 200, body: { repo: "mobile", skills: [], generatedAt: ago(0) } },
      "GET /api/queue/candidates?for=ENG-616": { status: 200, body: CANDIDATES },
      "POST /api/send": { status: 409, body: { error: "circle: ENG-616 → ENG-941 → ENG-616" } },
    });
    render(<SendSheet ticketKey="ENG-616" onStarted={vi.fn()} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Start after: nothing/ }));
    await settle();
    fireEvent.click(screen.getByRole("checkbox", { name: /ENG-941/ }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Send to the Queue" }));
    await settle();
    expect(screen.getByRole("region").textContent).toContain("would close a circle, ENG-616 → ENG-941 → ENG-616");
  });
});

describe("several tickets sent at once", () => {
  const row = (key: string, title: string) => ({ key, title, url: `${LINEAR}/${key}`, repo: "backend" as const }) as SendingSeveral["tickets"][number];
  const TICKETS = [row("ENG-950", "Store saved views"), row("ENG-951", "List saved views"), row("ENG-952", "Share a saved view")];
  const CLAUDE = { model: "claude-opus-5-5", effort: "high" } as const;

  it("says who merges as the Send sheet does: nobody but you, or Autopilot with Merge automatically on", () => {
    expect(nextSteps(TICKETS, "together").at(-1)).toBe("Nothing merges without you.");
    expect(nextSteps(TICKETS, "in_order").at(-1)).toBe("Nothing merges without you: the next one starts only once the one before it has merged.");
    expect(nextSteps(TICKETS, "together", true).at(-1)).toBe(
      "Autopilot merges each once Codex has approved the code and every check has passed; anything else waits for you.",
    );
    expect(nextSteps(TICKETS, "in_order", true).at(-1)).toBe(
      "Autopilot merges each once Codex has approved the code and every check has passed, and the next one starts then; anything else waits for you.",
    );
  });

  it("shows Autopilot's merge in the sheet when the switch is on", async () => {
    server({ "GET /api/shell": { status: 200, body: { ...shellData(), runAuto: { approvePlans: false, takeRecommended: false, autoMerge: true } } } });
    render(
      <ResourceProvider>
        <SendSeveral sending={{ tickets: TICKETS, order: "in_order" }} onChange={() => {}} onDone={() => {}} onQueue={() => {}} />
      </ResourceProvider>,
    );
    await settle();
    expect(screen.getByText(/Autopilot merges each once Codex has approved the code/)).toBeTruthy();
    expect(screen.queryByText(/Nothing merges without you/)).toBeNull();
  });

  it("sends each as a single Send, in order each after the one before, and stops at the first not sent", async () => {
    server({
      "POST /api/send": [
        { status: 200, body: { ok: true } },
        { status: 409, body: { error: "the ticket is closed" } },
      ],
    });
    const told: { key: string; sent: boolean | null; said: string }[] = [];
    await sendEach(
      TICKETS.map((one) => one.key),
      "in_order",
      CLAUDE,
      (one) => told.push(one),
    );
    expect(posted("/api/send")).toEqual([
      { ticket: "ENG-950", model: "claude-opus-5-5", effort: "high" },
      { ticket: "ENG-951", model: "claude-opus-5-5", effort: "high", after: ["ENG-950"] },
    ]);
    expect(told).toEqual([
      { key: "ENG-950", sent: true, said: "Sent: it starts now." },
      { key: "ENG-951", sent: false, said: "Not sent. The ticket is closed in Linear." },
      { key: "ENG-952", sent: false, said: "Not sent, as ENG-951 was not sent and it was to start after it." },
    ]);
  });

  it("sends the others together when one cannot be sent", async () => {
    server({
      "POST /api/send": [
        { status: 200, body: { ok: true } },
        { status: 409, body: { error: "busy" } },
        { status: 200, body: { ok: true, already: true } },
      ],
    });
    const told: { key: string; sent: boolean | null; said: string }[] = [];
    await sendEach(
      TICKETS.map((one) => one.key),
      "together",
      CLAUDE,
      (one) => told.push(one),
    );
    expect(posted("/api/send").map((body) => (body as { after?: unknown }).after)).toEqual([undefined, undefined, undefined]);
    expect(told.map((one) => [one.key, one.sent])).toEqual([
      ["ENG-950", true],
      ["ENG-951", false],
      ["ENG-952", true],
    ]);
    expect(told[1]?.said).toBe("Not sent. Every agent slot is in use. Send it when a run ends.");
    expect(told[2]?.said).toBe("It was with Autopilot already.");
  });

  it("shows the order, lets it change, and says which went once the sheet has sent them", async () => {
    server({ "POST /api/send": { status: 200, body: { ok: true } } });
    let sending: SendingSeveral = { tickets: TICKETS, order: "in_order" };
    const view = () => (
      <ResourceProvider>
        <SendSeveral sending={sending} onChange={(next) => (sending = next)} onQueue={vi.fn()} onDone={vi.fn()} />
      </ResourceProvider>
    );
    const { rerender } = render(view());
    await settle();
    expect(screen.getByText("then, once ENG-950 has merged")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move ENG-952 up" }));
    rerender(view());
    expect(sending.tickets.map((one) => one.key)).toEqual(["ENG-950", "ENG-952", "ENG-951"]);
    fireEvent.click(screen.getByRole("button", { name: "Send 3 tickets" }));
    await settle();
    const status = plain(screen.getByRole("status").textContent);
    expect(status).toContain("3 of 3 tickets sent");
    expect(status).toContain("Sent: it waits for ENG-952 to merge, then starts by itself.");
    expect(posted("/api/send").map((body) => (body as { after?: unknown }).after)).toEqual([undefined, ["ENG-950"], ["ENG-952"]]);
  });
});

/** A box of the Queue. */
function box(key: string, over: Partial<QueueTicket> = {}): QueueTicket {
  return {
    key,
    title: `Ticket ${key}`,
    url: `${LINEAR}/${key}`,
    repo: "backend",
    stands: "working",
    detail: "Implementing",
    after: [],
    setAside: [],
    canChange: false,
    circle: false,
    ...over,
  };
}

const BY = { where: "autopilot" as const, by: "sample-dev", at: ago(2 * HOUR) };
const STACK: QueuePage = {
  tickets: [
    box("ENG-940", { stands: "merged", detail: "api #38" }),
    box("ENG-941", { after: [{ key: "ENG-940", from: BY }] }),
    box("ENG-942", { stands: "held", detail: "Waits for ENG-941", after: [{ key: "ENG-941", from: BY }], canChange: true }),
    box("ENG-943", {
      stands: "held",
      detail: "Waits for ENG-941",
      after: [{ key: "ENG-941", from: { where: "linear" } }],
      setAside: [{ key: "ENG-905", title: "Fix the keyboard", url: `${LINEAR}/ENG-905`, by: "sample-dev", at: ago(HOUR) }],
      canChange: true,
    }),
    box("ENG-944", { stands: "held", detail: "Waits for ENG-942 and ENG-943", after: [{ key: "ENG-942", from: BY }, { key: "ENG-943", from: { where: "linear" } }], canChange: true }),
    box("ENG-906", { detail: "Plan review" }),
  ],
  generatedAt: ago(0),
};

function queue(page: QueuePage = STACK) {
  render(
    <ResourceProvider>
      <QueueCard page={page} now={NOW} />
    </ResourceProvider>,
  );
}

describe("the Queue", () => {
  it("draws the tickets in columns by how far along the chain each is, a chain first, then those nothing connects", () => {
    const layout = layoutOf(STACK.tickets);
    expect(layout.columns.map((column) => column.map((one) => one.key))).toEqual([["ENG-940", "ENG-906"], ["ENG-941"], ["ENG-942", "ENG-943"], ["ENG-944"]]);
    expect(layout.lines).toHaveLength(5);
    expect(layout.folded).toBe(0);
  });

  it("folds those nothing connects past the first column's room, and shows them on asking", () => {
    const many = { tickets: [...STACK.tickets, ...Array.from({ length: 9 }, (_, i) => box(`ENG-${960 + i}`))], generatedAt: ago(0) };
    expect(layoutOf(many.tickets).folded).toBe(10 + 1 - FIRST_COLUMN);
    queue(many);
    const more = screen.getByRole("button", { name: "Show 3 more" });
    expect(screen.queryByText("ENG-968")).toBeNull();
    fireEvent.click(more);
    expect(screen.getByText("ENG-968")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeTruthy();
  });

  it("says in words, for a screen reader and a phone, each column and what each ticket starts after", () => {
    queue();
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "First · 2 tickets",
      "Second · 1 ticket",
      "Third · 2 tickets",
      "Fourth · 1 ticket",
    ]);
    const last = screen.getByRole("article", { name: "ENG-944: Ticket ENG-944" });
    expect(last.textContent).toContain("Starts after ENG-942 and ENG-943.");
    expect(within(last).getByRole("link", { name: "Ticket ENG-944" }).getAttribute("href")).toBe("/features/ENG-944");
    expect(screen.getByText("Merged")).toBeTruthy();
  });

  it("takes off a wait set in Autopilot, and sets aside a block in Linear, from a waiting ticket's menu", async () => {
    server({
      "POST /api/features/ENG-944/waits": [
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true, letGo: true } },
      ],
    });
    queue();
    fireEvent.click(screen.getByRole("button", { name: "What ENG-944 starts after, and Start anyway" }));
    const menu = screen.getByRole("group", { name: "ENG-944: what it starts after" });
    expect(menu.textContent).toContain("Set by sample-dev · 2 h ago");
    expect(menu.textContent).toContain("Blocked in Linear");
    fireEvent.click(within(menu).getByRole("button", { name: "Remove" }));
    await settle();
    expect(within(menu).getByRole("status").textContent).toBe("ENG-944 no longer waits for ENG-942.");
    fireEvent.click(within(menu).getByRole("button", { name: "Don't wait for it" }));
    await settle();
    expect(within(menu).getByRole("status").textContent).toBe(
      "ENG-944 no longer waits for ENG-943. Linear still shows the block. Nothing is left to wait for: it starts by itself within a minute.",
    );
    expect(posted("/api/features/ENG-944/waits")).toEqual([{ remove: "ENG-942" }, { setAside: "ENG-943" }]);
  });

  it("lists a block not waited for, with who said so, and waits for it again", async () => {
    server({ "POST /api/features/ENG-943/waits": { status: 200, body: { ok: true } } });
    queue();
    fireEvent.click(screen.getByRole("button", { name: "What ENG-943 starts after, and Start anyway" }));
    const menu = screen.getByRole("group", { name: "ENG-943: what it starts after" });
    expect(menu.textContent).toContain("Blocked in Linear · sample-dev said not to wait for it · 1 h ago");
    fireEvent.click(within(menu).getByRole("button", { name: "Wait for it again" }));
    await settle();
    expect(posted("/api/features/ENG-943/waits")).toEqual([{ takeBack: "ENG-905" }]);
  });

  it("adds a wait, says a circle it would close, and starts anyway", async () => {
    server({
      "GET /api/queue/candidates?for=ENG-942": { status: 200, body: { tickets: [{ key: "ENG-906", title: "Ticket ENG-906", repo: "backend", state: "Agent working" }], generatedAt: ago(0) } },
      "POST /api/features/ENG-942/waits": { status: 409, body: { error: "circle: ENG-942 → ENG-906 → ENG-942" } },
      "POST /api/features/ENG-942/start-anyway": { status: 200, body: { ok: true } },
    });
    queue();
    fireEvent.click(screen.getByRole("button", { name: "What ENG-942 starts after, and Start anyway" }));
    const menu = screen.getByRole("group", { name: "ENG-942: what it starts after" });
    fireEvent.click(within(menu).getByRole("button", { name: "Add a wait" }));
    await settle();
    fireEvent.click(within(menu).getByRole("checkbox", { name: /ENG-906/ }));
    await settle();
    expect(within(menu).getByRole("status").textContent).toBe(
      "Not added: that would close a circle, ENG-942 → ENG-906 → ENG-942, and none of them could start by itself.",
    );
    fireEvent.click(within(menu).getByRole("button", { name: "Start anyway" }));
    await settle();
    expect(within(menu).getByRole("status").textContent).toBe("ENG-942 is starting.");
  });

  it("draws tickets that wait for one another with their lines, each saying so", () => {
    const page: QueuePage = {
      tickets: [
        box("ENG-931", { stands: "held", detail: "Waits for ENG-932", after: [{ key: "ENG-932", from: { where: "linear" } }], canChange: true, circle: true }),
        box("ENG-932", { stands: "held", detail: "Waits for ENG-931", after: [{ key: "ENG-931", from: { where: "linear" } }], canChange: true, circle: true }),
      ],
      generatedAt: ago(0),
    };
    const layout = layoutOf(page.tickets);
    expect(layout.lines).toEqual([
      { from: "ENG-932", to: "ENG-931", circle: true },
      { from: "ENG-931", to: "ENG-932", circle: true },
    ]);
    queue(page);
    expect(plain(screen.getByRole("article", { name: "ENG-931: Ticket ENG-931" }).textContent)).toContain("It and ENG-932 wait for each other: neither starts by itself.");
  });

  it("says in one line that nothing is in it", () => {
    queue({ tickets: [], generatedAt: ago(0) });
    expect(screen.getByText("Nothing is in the Queue")).toBeTruthy();
  });
});

describe("a held ticket's words, for both kinds of wait", () => {
  const word = (over: Partial<HeldWord> = {}): HeldWord => ({
    blockers: [
      { key: "ENG-902", title: "Paginate the audit log", url: `${LINEAR}/ENG-902`, waits: "merge", from: { where: "linear" } },
      { key: "ENG-904", title: "Move CSV exports to a queue", url: `${LINEAR}/ENG-904`, waits: "merge", from: BY },
    ],
    circle: null,
    turn: null,
    since: ago(HOUR),
    ...over,
  });

  it("says where each was set, and how each is taken off", () => {
    server();
    render(
      <ResourceProvider>
        <HeldCard held={word()} ticketKey="ENG-930" starting={false} onStart={vi.fn()} />
      </ResourceProvider>,
    );
    const card = screen.getByRole("region", { name: "Waiting to start" });
    expect(card.textContent).toContain("Waits for ENG-902 and ENG-904 to merge.");
    const rows = within(card).getAllByRole("listitem");
    expect(rows[0]!.textContent).toContain("Blocked in Linear");
    expect(within(rows[0]!).getByRole("button", { name: "Don't wait for it" })).toBeTruthy();
    expect(rows[1]!.textContent).toContain("Set by sample-dev");
    expect(within(rows[1]!).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(card.textContent).toContain("Don't wait for it changes nothing in Linear: Linear still shows the block");
    expect(within(card).getByRole("link", { name: "See it in the Queue" }).getAttribute("href")).toBe("/development?tab=queue");
  });

  it("shows no change to a person who may not start it", () => {
    render(
      <ResourceProvider>
        <HeldCard held={word()} ticketKey="ENG-930" starting={false} />
      </ResourceProvider>,
    );
    const card = screen.getByRole("region", { name: "Waiting to start" });
    expect(within(card).queryByRole("button")).toBeNull();
  });
});
