// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Status } from "../src/api/types";
import { ActorMark } from "../src/components/ActorMark";
import { Avatar } from "../src/components/Avatar";
import { Button, ButtonLink } from "../src/components/Button";
import type { ButtonVariant } from "../src/components/Button";
import { RepoChip } from "../src/components/Chip";
import { DataTable } from "../src/components/DataTable";
import { EmptyState } from "../src/components/EmptyState";
import { ExternalLink } from "../src/components/ExternalLink";
import { GateCard } from "../src/components/GateCard";
import { PartList } from "../src/components/PartList";
import { PipelineStrip } from "../src/components/PipelineStrip";
import { StatusMark, StatusPill } from "../src/components/StatusPill";
import { NOW, gate } from "./support";

afterEach(cleanup);

const STATUS_LABELS: [Status, string][] = [
  ["queued", "Queued"],
  ["agent_working", "Agent working"],
  ["needs_you", "Needs you"],
  ["failed", "Failed"],
  ["blocked", "Blocked"],
  ["merged", "Merged"],
  ["cancelled", "Cancelled"],
];

// Addresses the server might send that must never become a link or a picture.
const UNSAFE_ADDRESSES = [
  "http://example.com/",
  "javascript:alert(1)",
  "data:text/html,<p>x</p>",
  "//example.com/",
  "/linear/ENG-901",
  " https://example.com/",
  "",
];

describe("StatusPill", () => {
  it.each(STATUS_LABELS)("shows %s as a dot and the label %s", (status, label) => {
    const { container } = render(<StatusPill status={status} />);
    const dots = container.querySelectorAll(".status__dot");
    expect(dots).toHaveLength(1);
    expect(dots[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(dots[0]?.textContent).toBe("");
    expect(container.querySelector(".status__label")?.textContent).toBe(label);
    expect(container.textContent).toBe(label);
  });

  it("pulses only while the agent is working", () => {
    for (const [status] of STATUS_LABELS) {
      const { container, unmount } = render(<StatusPill status={status} />);
      const pulses = container.querySelector(".status__dot")?.hasAttribute("data-pulse");
      expect(pulses).toBe(status === "agent_working");
      unmount();
    }
  });

  it("is a tinted pill, or the dot and label alone", () => {
    const pill = render(<StatusPill status="failed" />);
    expect(pill.container.querySelector(".status")?.getAttribute("data-variant")).toBe("pill");
    pill.unmount();
    const dot = render(<StatusPill status="failed" variant="dot" />);
    expect(dot.container.querySelector(".status")?.getAttribute("data-variant")).toBe("dot");
  });

  it("shows a status it does not know as it came, in a neutral colour", () => {
    const { container } = render(<StatusPill status={"on_hold" as Status} />);
    expect(container.textContent).toBe("on_hold");
    expect(container.querySelector(".status")?.getAttribute("data-tone")).toBe("neutral");
  });

  it("can carry a count after the label", () => {
    const { container } = render(<StatusMark tone="pending" label="Needs you" count={4} />);
    expect(container.querySelector(".status__label")?.textContent).toBe("Needs you");
    expect(container.querySelector(".status__count")?.textContent).toBe("4");
  });
});

describe("ExternalLink", () => {
  it("makes a link that opens in a new tab from an https address", () => {
    render(<ExternalLink href="https://example.com/linear/ENG-901">ENG-901</ExternalLink>);
    const link = screen.getByRole("link", { name: /ENG-901/ });
    expect(link.getAttribute("href")).toBe("https://example.com/linear/ENG-901");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.textContent).toBe("ENG-901 (opens in a new tab)");
  });

  it.each(UNSAFE_ADDRESSES)("leaves the text as text for the address %j", (href) => {
    const { container } = render(<ExternalLink href={href}>ENG-901</ExternalLink>);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("ENG-901");
  });

  it("leaves the text as text when there is no address", () => {
    const { container } = render(<ExternalLink href={null}>ENG-901</ExternalLink>);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("ENG-901");
  });
});

describe("GateCard", () => {
  function renderCard(over: Parameters<typeof gate>[0] = {}) {
    return render(
      <ul>
        <GateCard gate={gate(over)} now={NOW} />
      </ul>,
    );
  }

  it("has exactly one primary button, and it is the gate's action", () => {
    const { container } = renderCard();
    const primary = container.querySelectorAll('[data-variant="primary"]');
    expect(primary).toHaveLength(1);
    const action = screen.getByRole("link", { name: /Review and merge/ });
    expect(action).toBe(primary[0]);
    expect(action.getAttribute("href")).toBe("https://example.com/github/web/pull/12");
    expect(action.getAttribute("target")).toBe("_blank");
    expect(action.getAttribute("rel")).toBe("noopener noreferrer");
    // Cards can share an action label. The ticket's title tells them apart.
    const described = document.getElementById(action.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe("Show the plan name on the billing page");
  });

  it("says what waits, on which ticket, in which repository, and for how long", () => {
    renderCard();
    const card = screen.getByRole("listitem");
    expect(within(card).getByRole("heading", { name: "Ready to merge" })).toBeTruthy();
    expect(within(card).getByRole("link", { name: /ENG-901/ })).toBeTruthy();
    expect(card.textContent).toContain("Show the plan name on the billing page");
    expect(card.textContent).toContain("Web");
    expect(card.textContent).toContain("1 pull request · Waiting 3 h");
  });

  it.each(UNSAFE_ADDRESSES)("does not make the action a link for the address %j", (href) => {
    const { container } = renderCard({ action: { label: "Review and merge", href } });
    expect(container.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    const action = screen.getByRole("button", { name: "Review and merge" });
    expect(action.hasAttribute("disabled")).toBe(true);
    for (const link of container.querySelectorAll("a")) {
      expect(link.getAttribute("href")).toMatch(/^https:\/\//);
    }
  });

  it("lists every pull request of a ticket that is done in several repositories", () => {
    const parts = [
      {
        repo: "backend" as const,
        pull: { repo: "backend", number: 31, url: "https://example.com/github/backend/pull/31", state: "merged" as const },
      },
      {
        repo: "web" as const,
        pull: { repo: "web", number: 12, url: "https://example.com/github/web/pull/12", state: "open" as const },
      },
    ];
    const { container, unmount } = renderCard({ parts });
    const lines = within(container.querySelector("ol") as HTMLElement).getAllByRole("listitem");
    // A merged pull request has a tick where its number in the order was.
    expect(lines.map((line) => line.textContent)).toEqual([
      "BackendPull request #31 (opens in a new tab)Merged",
      "2WebPull request #12 (opens in a new tab)Open",
    ]);
    // The card has room for the words.
    expect(lines.map((line) => line.querySelector(".part__state")?.textContent)).toEqual(["Merged", "Open"]);
    // The card still has its one button.
    expect(container.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    unmount();

    // One repository is named at the top of the card already, and is not named twice.
    const single = renderCard({ parts: parts.slice(1) });
    expect(single.container.querySelector("ol")).toBeNull();
    expect(single.container.querySelector(".part")).toBeNull();
    expect(single.container.querySelectorAll(".chip")).toHaveLength(1);
    single.unmount();

    // A card is drawn whatever the server sent as its parts.
    for (const odd of [null, "backend", [null, { pull: null }], [{ repo: "web", pull: { number: {} } }]]) {
      const card = renderCard({ parts: odd as unknown as typeof parts });
      expect(card.container.querySelector("ol")).toBeNull();
      expect(card.container.textContent).toContain("ENG-901");
      card.unmount();
    }
  });

  it("does not make the ticket a link for an address that is not https", () => {
    const { container } = renderCard({ ticketUrl: "javascript:alert(1)" });
    expect(screen.queryByRole("link", { name: /ENG-901/ })).toBeNull();
    expect(container.textContent).toContain("ENG-901");
  });

  it("shows what the server sent as text, never as markup", () => {
    const markup = '<img src="x" onerror="alert(1)"><b>bold</b>';
    const { container } = renderCard({
      ticketTitle: markup,
      detail: markup,
      action: { label: markup, href: "https://example.com/" },
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector(".gate-card__ticket")?.textContent).toContain(markup);
  });
});

describe("PipelineStrip", () => {
  const segments = STATUS_LABELS.map(([status], index) => ({ status, count: index }));

  it("has one button per status, with its label and its count", () => {
    render(<PipelineStrip segments={segments} selected={null} onSelect={() => {}} />);
    const strip = screen.getByRole("group", { name: "Filter tickets by status" });
    const buttons = within(strip).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Queued, 0 tickets",
      "Agent working, 1 ticket",
      "Needs you, 2 tickets",
      "Failed, 3 tickets",
      "Blocked, 4 tickets",
      "Merged, 5 tickets",
      "Cancelled, 6 tickets",
    ]);
    for (const [index, button] of buttons.entries()) {
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect(button.querySelector(".status__dot")).not.toBeNull();
      expect(button.querySelector(".status__label")?.textContent).toBe(STATUS_LABELS[index]?.[1]);
      expect(button.querySelector(".pipeline__count")?.textContent).toBe(String(index));
    }
  });

  it("selects a status when its segment is pressed, and clears it when pressed again", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <PipelineStrip segments={segments} selected={null} onSelect={onSelect} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Failed, 3 tickets" }));
    expect(onSelect).toHaveBeenLastCalledWith("failed");

    rerender(<PipelineStrip segments={segments} selected="failed" onSelect={onSelect} />);
    const failed = screen.getByRole("button", { name: "Failed, 3 tickets" });
    expect(failed.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(failed);
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });
});

describe("Button", () => {
  const variants: ButtonVariant[] = ["primary", "secondary", "tertiary", "ghost", "destructive"];

  it.each(variants)("is a real button in the %s look", (variant) => {
    render(<Button variant={variant}>Go</Button>);
    const button = screen.getByRole("button", { name: "Go" });
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("data-variant")).toBe(variant);
    expect(button.getAttribute("data-size")).toBe("default");
  });

  it.each(["compact", "large"] as const)("comes in the %s height", (size) => {
    render(
      <Button variant="secondary" size={size}>
        Go
      </Button>,
    );
    expect(screen.getByRole("button").getAttribute("data-size")).toBe(size);
  });

  it("is a real link when it goes somewhere", () => {
    render(
      <ButtonLink variant="primary" href="/auth/start">
        Go
      </ButtonLink>,
    );
    const link = screen.getByRole("link", { name: "Go" });
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("/auth/start");
  });
});

describe("Avatar and ActorMark", () => {
  it("shows a picture only from an https address", () => {
    const safe = render(<Avatar name="Sample Person" src="https://example.com/a.png" />);
    const picture = safe.container.querySelector("img");
    expect(picture?.getAttribute("src")).toBe("https://example.com/a.png");
    expect(picture?.getAttribute("alt")).toBe("");
    expect(picture?.getAttribute("referrerpolicy")).toBe("no-referrer");
    safe.unmount();

    for (const src of UNSAFE_ADDRESSES) {
      const unsafe = render(<Avatar name="Sample Person" src={src} />);
      expect(unsafe.container.querySelector("img")).toBeNull();
      expect(unsafe.container.textContent).toBe("SP");
      unsafe.unmount();
    }
  });

  it("falls back to initials when the picture does not load", () => {
    const { container } = render(<Avatar name="Sample Person" src="https://example.com/a.png" />);
    const picture = container.querySelector("img");
    if (picture === null) throw new Error("no picture");
    fireEvent.error(picture);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("SP");
  });

  it("marks the agent with the spark and a person with an avatar, and names both", () => {
    const agent = render(<ActorMark actor="agent" />);
    expect(agent.container.querySelector("svg.spark")).not.toBeNull();
    expect(agent.container.textContent).toBe("Agent");
    agent.unmount();

    const person = render(<ActorMark actor="person" who="sample-admin" />);
    expect(person.container.querySelector("svg.spark")).toBeNull();
    expect(person.container.querySelector(".avatar")).not.toBeNull();
    expect(person.container.querySelector(".visually-hidden")?.textContent).toBe("sample-admin");
  });
});

describe("PartList", () => {
  const pull = (number: number, state: "open" | "merged" | "closed", repo = "web") => ({
    repo,
    number,
    url: `https://example.com/github/${repo}/pull/${number}`,
    state,
  });

  it("shows the ticket's repository when it has no parts", () => {
    // A ticket that is not planned yet, and a server from before plans.
    const none = render(<PartList parts={[]} repo={null} />);
    expect(none.container.querySelector(".visually-hidden")?.textContent).toBe("No repository");
    none.unmount();
    const older = render(<PartList parts={undefined} repo="mobile" />);
    expect(older.container.textContent).toBe("Mobile");
    expect(older.container.querySelector("ol")).toBeNull();
  });

  it("shows one repository with its pull request's number, once it has one", () => {
    const waiting = render(<PartList parts={[{ repo: "web", pull: null }]} repo="web" />);
    expect(waiting.container.textContent).toBe("Web");
    expect(waiting.container.querySelector("a")).toBeNull();
    waiting.unmount();

    const { container } = render(<PartList parts={[{ repo: "web", pull: pull(48, "open") }]} repo="web" />);
    // The number alone is what shows. A screen reader is told what the number is.
    const link = screen.getByRole("link", { name: /^Pull request ?#48/ });
    expect(link.textContent).toBe("Pull request #48 (opens in a new tab)");
    expect([...link.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("")).toBe("#48");
    expect(link.getAttribute("href")).toBe("https://example.com/github/web/pull/48");
    expect(link.getAttribute("target")).toBe("_blank");
    // One repository is no list, and the ticket's own status says where it stands.
    expect(container.querySelector("ol")).toBeNull();
    expect(container.querySelector(".part__step")).toBeNull();
  });

  it("lists several in the order they are to be merged, each with where its pull request stands", () => {
    const parts = [
      { repo: "backend" as const, pull: pull(31, "merged", "backend") },
      { repo: "web" as const, pull: pull(48, "open") },
      { repo: "mobile" as const, pull: pull(7, "closed", "mobile") },
      { repo: "web" as const, pull: null },
    ];
    const { unmount } = render(<PartList repo="backend" parts={parts} />);
    const lines = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(screen.getByRole("list").tagName).toBe("OL");
    // Every line says in words where its pull request stands.
    expect(lines.map((line) => line.textContent)).toEqual([
      "BackendPull request #31 (opens in a new tab)Merged",
      "2WebPull request #48 (opens in a new tab)Open",
      "MobilePull request #7 (opens in a new tab)Closed",
      "4Web–No pull request yet",
    ]);
    // The words are for a screen reader. What shows is the step: its place in the order,
    // a tick once the pull request is merged, a cross when it was closed.
    const steps = lines.map((line) => line.querySelector(".part__step") as HTMLElement);
    expect(steps.map((step) => step.getAttribute("data-state"))).toEqual(["merged", null, "closed", null]);
    expect(steps.map((step) => step.textContent)).toEqual(["", "2", "", "4"]);
    expect(steps.map((step) => step.querySelectorAll("svg").length)).toEqual([1, 0, 1, 0]);
    // The tick is one stroke and the cross is two.
    expect(steps.map((step) => step.querySelectorAll("path").length)).toEqual([1, 0, 2, 0]);
    expect(steps.every((step) => step.getAttribute("aria-hidden") === "true")).toBe(true);
    // A pointer that rests on a step is told the word.
    expect(steps.map((step) => step.getAttribute("title"))).toEqual(["Merged", "Open", "Closed", null]);
    expect(lines.flatMap((line) => [...line.querySelectorAll(".part__state")])).toHaveLength(0);
    expect(lines.slice(0, 3).map((line) => line.querySelectorAll(".visually-hidden").length)).toEqual([3, 3, 3]);
    expect(within(lines[0]!).getByRole("link").getAttribute("href")).toBe(
      "https://example.com/github/backend/pull/31",
    );
    unmount();

    // Where there is room, the words are shown.
    render(<PartList repo="backend" parts={parts} showState />);
    const spelled = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(spelled.map((line) => line.querySelector(".part__state")?.textContent)).toEqual([
      "Merged",
      "Open",
      "Closed",
      undefined,
    ]);
  });

  it("draws what a newer or a broken server sends without falling over", () => {
    const odd = [
      { repo: "infra", pull: { repo: "x", number: 7, url: "javascript:alert(1)", state: "draft" } },
      null,
      { pull: null },
      { repo: "web", pull: null },
    ] as unknown as Parameters<typeof PartList>[0]["parts"];
    const { container } = render(<PartList parts={odd} repo={null} />);
    const lines = within(screen.getByRole("list")).getAllByRole("listitem");
    // What is no part is left out. A repository and a state it does not know are shown as sent.
    expect(lines.map((line) => line.textContent)).toEqual(["1InfraPull request #7draft", "2Web–No pull request yet"]);
    expect(container.querySelector("a")).toBeNull();
    // A state it does not know is no tick and no cross.
    expect(lines[0]!.querySelector(".part__step")?.getAttribute("data-state")).toBeNull();

    const notAList = render(<PartList parts={"backend" as unknown as undefined} repo="web" />);
    expect(notAList.container.textContent).toBe("Web");
    notAList.unmount();

    // A pull request that cannot be drawn is left out. Its repository is still shown.
    const broken = [
      { repo: "web", pull: { repo: "x", number: {}, url: "https://example.com/p", state: "open" } },
      { repo: "backend", pull: { repo: "x", number: 7, url: null, state: "open" } },
      { repo: "mobile", pull: "#7" },
    ] as unknown as Parameters<typeof PartList>[0]["parts"];
    const drawn = render(<PartList parts={broken} repo={null} />);
    expect(within(drawn.container).getAllByRole("listitem").map((line) => line.textContent)).toEqual([
      "1Web–No pull request yet",
      "2Backend–No pull request yet",
      "3Mobile–No pull request yet",
    ]);
  });
});

describe("RepoChip", () => {
  it("names the repository, or says there is none", () => {
    const web = render(<RepoChip repo="web" />);
    expect(web.container.textContent).toBe("Web");
    web.unmount();
    const none = render(<RepoChip repo={null} />);
    expect(none.container.querySelector(".visually-hidden")?.textContent).toBe("No repository");
  });
});

describe("DataTable", () => {
  const columns = [
    { key: "name", header: "Name", cell: (row: { id: string; name: string }) => row.name },
    { key: "id", header: "Id", cell: (row: { id: string; name: string }) => row.id },
  ];
  const rows = [
    { id: "1", name: "First" },
    { id: "2", name: "Second" },
  ];

  it("is a real table with a caption, column headers and a row per item", () => {
    render(<DataTable caption="Things" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    const table = screen.getByRole("table", { name: "Things" });
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((header) => header.textContent)).toEqual(["Name", "Id"]);
    for (const header of headers) expect(header.getAttribute("scope")).toBe("col");
    const body = within(table).getAllByRole("row").slice(1);
    expect(body.map((row) => row.textContent)).toEqual(["First1", "Second2"]);
  });

  it("says so when there are no rows", () => {
    render(
      <DataTable
        caption="Things"
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        emptyLine="Nothing here."
      />,
    );
    const cell = screen.getByRole("cell", { name: "Nothing here." });
    expect(cell.getAttribute("colspan")).toBe("2");
  });

  it("shows grey rows, hidden from screen readers, while it loads", () => {
    const { container } = render(
      <DataTable
        caption="Things"
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        skeletonRows={3}
      />,
    );
    expect(container.querySelector("table")?.getAttribute("aria-busy")).toBe("true");
    const placeholders = container.querySelectorAll('tbody tr[aria-hidden="true"]');
    expect(placeholders).toHaveLength(3);
  });

  // A header that follows the page sits a top bar's height down in a box that scrolls, over the
  // first rows: the box scrolls only when the table is wider than it, and its header then stays put.
  it("scrolls sideways in its own box only when the table is wider than the box", () => {
    const sizes = (scroll: number, client: number) => {
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(scroll);
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(client);
    };
    sizes(600, 600);
    const fits = render(<DataTable caption="Fits" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    const fitting = fits.container.querySelector(".data-table-box");
    expect(fitting?.contains(screen.getByRole("table", { name: "Fits" }))).toBe(true);
    expect(fitting?.hasAttribute("data-sideways")).toBe(false);
    cleanup();

    sizes(900, 600);
    const wide = render(<DataTable caption="Wide" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    expect(wide.container.querySelector(".data-table-box")?.hasAttribute("data-sideways")).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("EmptyState", () => {
  it("shows one line, and a reason and an action when it has them", () => {
    render(
      <EmptyState
        icon={<span />}
        line="Nothing yet"
        detail="Come back later."
        action={<Button variant="secondary">Retry</Button>}
      />,
    );
    expect(screen.getByText("Nothing yet").tagName).toBe("P");
    expect(screen.getByText("Come back later.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("can be the page's heading", () => {
    render(<EmptyState heading icon={<span />} line="No access" />);
    expect(screen.getByRole("heading", { level: 1, name: "No access" })).toBeTruthy();
  });
});
