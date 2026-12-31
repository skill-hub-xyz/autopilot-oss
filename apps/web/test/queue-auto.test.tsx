// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { HeldWord, QueuePage, QueueTicket } from "../src/api/types";
import { SendSeveral, nextSteps, sendEach, type SendingSeveral } from "../src/screens/development/SendSeveral";
import { HeldCard } from "../src/screens/held";
import { QueueCard, fromWords } from "../src/screens/queue/Queue";
import { HOUR, NOW, ago, resetBrowser, serve, shellData, signedIn, type Call, type Reply } from "./support";

/**
 * Let Autopilot decide: the third way to send several tickets, the Queue while their order is
 * worked out, once it is, and when it could not be, and the words of the three kinds of wait.
 * Against a stand-in server; every name is made up.
 */

const LINEAR = "https://example.com/linear";
const BATCH = "0a1b2c3d4e5f";

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

let calls: Call[] = [];
function server(routes: Record<string, Reply | Reply[] | ((call: Call) => Reply)> = {}) {
  calls = serve({ "GET /api/shell": { status: 200, body: shellData() }, ...routes });
}
const posted = (url: string) => calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null") as unknown);
const plain = (text: string | null | undefined) => (text ?? "").replace(/‑/g, "-");

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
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

const row = (key: string, title: string) => ({ key, title, url: `${LINEAR}/${key}`, repo: "backend" as const }) as SendingSeveral["tickets"][number];
const TICKETS = [row("ENG-971", "Add a billing address"), row("ENG-972", "Edit the billing address"), row("ENG-975", "Fix the upload crash")];
const CLAUDE = { model: "claude-opus-5-5", effort: "high" } as const;

describe("the sheet's third way", () => {
  it("offers Let Autopilot decide first, picked, with its line, and lists the tickets plainly", async () => {
    server();
    render(
      <ResourceProvider>
        <SendSeveral sending={{ tickets: TICKETS, order: "auto" }} onChange={() => {}} onDone={() => {}} onQueue={() => {}} />
      </ResourceProvider>,
    );
    await settle();
    const ways = screen.getAllByRole("radio");
    expect(ways.map((one) => one.closest("label")?.textContent?.split("It reads")[0]?.split("They run")[0]?.split("Each starts")[0])).toEqual([
      "Let Autopilot decide",
      "Together",
      "In order",
    ]);
    expect((ways[0] as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("It reads the tickets and the code, and finds which must wait for another to merge. The rest start together.")).toBeTruthy();
    expect(screen.queryByText(/then, once/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Move ENG/ })).toBeNull();
  });

  it("says what happens next: once what they need has merged, and who merges", () => {
    const steps = nextSteps(TICKETS, "auto");
    expect(steps[1]).toBe("The ones nothing holds then start side by side. The rest wait in the Queue, each saying why, and start by themselves once what they need has merged.");
    expect(steps.at(-1)).toBe("Nothing merges without you.");
    expect(nextSteps(TICKETS, "auto", true).at(-1)).toBe("Autopilot merges each once Codex has approved the code and every check has passed; anything else waits for you.");
  });

  it("makes one batch, sends each into it, then says every one it could send is sent", async () => {
    server({
      "POST /api/queue/batches": { status: 200, body: { id: BATCH } },
      "POST /api/send": [
        { status: 200, body: { ok: true, batch: BATCH } },
        { status: 409, body: { error: "the ticket is closed" } },
        { status: 200, body: { ok: true, batch: BATCH } },
      ],
      [`POST /api/queue/batches/${BATCH}`]: { status: 200, body: { ok: true } },
    });
    const told: { key: string; sent: boolean | null; said: string }[] = [];
    await sendEach(
      TICKETS.map((one) => one.key),
      "auto",
      CLAUDE,
      (one) => told.push(one),
    );
    expect(posted("/api/queue/batches")).toEqual([{ tickets: ["ENG-971", "ENG-972", "ENG-975"] }]);
    expect(posted("/api/send")).toEqual(TICKETS.map((one) => ({ ticket: one.key, model: "claude-opus-5-5", effort: "high", batch: BATCH })));
    expect(posted(`/api/queue/batches/${BATCH}`)).toEqual([{ act: "sent" }]);
    expect(told).toEqual([
      { key: "ENG-971", sent: true, said: "Sent: Autopilot is working out its place in the order." },
      { key: "ENG-972", sent: false, said: "Not sent. The ticket is closed in Linear." },
      { key: "ENG-975", sent: true, said: "Sent: Autopilot is working out its place in the order." },
    ]);
  });

  it("sends none when the batch cannot be made", async () => {
    server({ "POST /api/queue/batches": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    const told: { key: string; sent: boolean | null }[] = [];
    await sendEach(
      TICKETS.map((one) => one.key),
      "auto",
      CLAUDE,
      (one) => told.push(one),
    );
    expect(posted("/api/send")).toEqual([]);
    expect(told.map((one) => one.sent)).toEqual([false, false, false]);
  });

  it("shows the Queue once every one is sent", async () => {
    server({
      "POST /api/queue/batches": { status: 200, body: { id: BATCH } },
      "POST /api/send": { status: 200, body: { ok: true, batch: BATCH } },
      [`POST /api/queue/batches/${BATCH}`]: { status: 200, body: { ok: true } },
    });
    const onQueue = vi.fn();
    render(
      <ResourceProvider>
        <SendSeveral sending={{ tickets: TICKETS, order: "auto" }} onChange={() => {}} onDone={() => {}} onQueue={onQueue} />
      </ResourceProvider>,
    );
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Send 3 tickets" }));
    await settle();
    expect(onQueue).toHaveBeenCalledTimes(1);
  });
});

function box(key: string, over: Partial<QueueTicket> = {}): QueueTicket {
  return { key, title: `Ticket ${key}`, url: `${LINEAR}/${key}`, repo: "backend", stands: "working", detail: "Implementing", after: [], setAside: [], canChange: false, circle: false, ...over };
}

const KEYS = ["ENG-971", "ENG-972", "ENG-975"];
const page = (state: "working" | "ordered" | "failed", over: Partial<QueuePage> = {}): QueuePage => {
  const ordering = { id: BATCH, keys: KEYS, state, by: "sample-dev", sentAt: ago(3 * 60_000), canAct: true };
  if (state === "working") {
    return { tickets: [...KEYS.map((key) => box(key, { stands: "ordering", detail: "Being ordered" })), box("ENG-906")], orderings: [ordering], generatedAt: ago(0), ...over };
  }
  if (state === "failed") {
    return {
      tickets: [...KEYS.map((key) => box(key, { stands: "held", detail: "Not started" })), box("ENG-906")],
      orderings: [{ ...ordering, why: "it could not read the repositories." }],
      generatedAt: ago(0),
      ...over,
    };
  }
  return {
    tickets: [
      box("ENG-971"),
      box("ENG-972", { stands: "held", detail: "Waits for ENG-971", after: [{ key: "ENG-971", from: { where: "ordered", why: "Calls ENG-971's new endpoint", at: ago(60_000) } }], canChange: true }),
      box("ENG-975"),
    ],
    orderings: [{ ...ordering, started: 2, waiting: 1 }],
    generatedAt: ago(0),
    ...over,
  };
};

function queue(shown: QueuePage) {
  return render(
    <ResourceProvider>
      <QueueCard page={shown} now={NOW} />
    </ResourceProvider>,
  );
}

describe("the Queue, for tickets sent with Let Autopilot decide", () => {
  it("while their order is worked out: says so, keeps them apart, and offers Start them together", async () => {
    server({ [`POST /api/queue/batches/${BATCH}`]: { status: 200, body: { ok: true } } });
    queue(page("working"));
    expect(screen.getByText(/Autopilot is working out the order of the 3 tickets sent together/)).toBeTruthy();
    const group = screen.getByRole("region", { name: "Sent together · 3 tickets, no order yet" });
    expect(within(group).getAllByRole("article").map((one) => one.getAttribute("data-queue-key"))).toEqual(KEYS);
    expect(within(group).getAllByText("Ordering")).toHaveLength(3);
    expect(screen.getByText(/3 being ordered/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start them together" }));
    await settle();
    expect(posted(`/api/queue/batches/${BATCH}`)).toEqual([{ act: "together" }]);
  });

  it("once known: how many started and wait, each wait Autopilot set with why, and a Dismiss this browser remembers", () => {
    const shown = page("ordered");
    const { unmount } = queue(shown);
    expect(plain(screen.getByText(/Autopilot worked out the order/).textContent)).toBe("Autopilot worked out the order of the 3 tickets sent together: 2 started, 1 waits for a merge. Each wait it set says why.");
    const waiting = screen.getByRole("article", { name: "ENG-972: Ticket ENG-972" });
    expect(waiting.textContent).toContain("Calls ENG-971's new endpoint");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Autopilot worked out the order/)).toBeNull();
    unmount();
    queue(shown);
    expect(screen.queryByText(/Autopilot worked out the order/)).toBeNull();
    // A line of another send still shows.
    cleanup();
    queue({ ...shown, orderings: [{ ...shown.orderings![0]!, id: "ffffffffffff" }] });
    expect(screen.getByText(/Autopilot worked out the order/)).toBeTruthy();
  });

  it("when it could not be: why, none started, Try again and Start them together", async () => {
    server({ [`POST /api/queue/batches/${BATCH}`]: { status: 200, body: { ok: true } } });
    queue(page("failed"));
    expect(screen.getByText("Autopilot could not work out the order of the 3 tickets sent together: it could not read the repositories. None has started.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Sent together · 3 tickets, not started" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(posted(`/api/queue/batches/${BATCH}`)).toEqual([{ act: "again" }]);
  });

  it("offers no Try again to a person who did not send them, and says which they may not start", async () => {
    server({ [`POST /api/queue/batches/${BATCH}`]: { status: 200, body: { ok: true, left: ["ENG-972"] } } });
    const failed = page("failed");
    queue({ ...failed, orderings: [{ ...failed.orderings![0]!, canAct: false }] });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start them together" }));
    await settle();
    expect(plain(screen.getByText(/not yours to start/).textContent)).toBe("The others started. ENG-972 is not yours to start, and stays as before.");
  });
});

describe("the three kinds of wait", () => {
  it("says who set each: a person, Autopilot, or Linear", () => {
    expect(fromWords({ where: "autopilot", by: "sample-dev", at: ago(2 * HOUR) }, NOW)).toBe("Set by sample-dev · 2 h ago");
    expect(fromWords({ where: "ordered", why: "Both change the billing page", at: ago(2 * HOUR) }, NOW)).toBe("Set by Autopilot · 2 h ago");
    expect(fromWords({ where: "linear" }, NOW)).toBe("Blocked in Linear");
  });

  it("shows on the ticket's page why Autopilot set a wait, and lets it be removed as a person's", () => {
    server();
    const held: HeldWord = {
      blockers: [{ key: "ENG-971", title: "Add a billing address", url: `${LINEAR}/ENG-971`, waits: "merge", from: { where: "ordered", why: "Calls ENG-971's new endpoint", at: ago(HOUR) } }],
      circle: null,
      turn: null,
      since: ago(HOUR),
    };
    render(
      <ResourceProvider>
        <HeldCard held={held} ticketKey="ENG-972" starting={false} onStart={vi.fn()} />
      </ResourceProvider>,
    );
    const card = screen.getByRole("region", { name: "Waiting to start" });
    const rows = within(card).getAllByRole("listitem");
    expect(rows[0]!.textContent).toContain("Set by Autopilot");
    expect(rows[0]!.textContent).toContain("Calls ENG-971's new endpoint");
    expect(within(rows[0]!).getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(card.textContent).not.toContain("Don't wait for it changes nothing in Linear");
  });

  it("says truthfully why a ticket of the batch waits while its order is worked out, or could not be", () => {
    server();
    const word = (ordering: "working" | "failed"): HeldWord => ({ blockers: [], circle: null, turn: null, since: ago(HOUR), ordering });
    const { unmount } = render(
      <ResourceProvider>
        <HeldCard held={word("working")} ticketKey="ENG-972" starting={false} onStart={vi.fn()} />
      </ResourceProvider>,
    );
    expect(screen.getByText(/Autopilot is working out their order/)).toBeTruthy();
    unmount();
    render(
      <ResourceProvider>
        <HeldCard held={word("failed")} ticketKey="ENG-972" starting={false} onStart={vi.fn()} />
      </ResourceProvider>,
    );
    expect(screen.getByText(/Autopilot could not work out their order, so nothing starts it by itself/)).toBeTruthy();
  });
});
