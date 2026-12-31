// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ACT_AS_WORDS, REVIEW_WORDS } from "@autopilot/core/screens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import { SignedInProvider } from "../src/api/signed-in";
import type { FeatureDetail, FeatureReviewing, PullReviewing, ReviewAsk, Session } from "../src/api/types";
import { ReviewingCard } from "../src/screens/feature/Reviewing";
import { NeedsReview } from "../src/screens/home/NeedsReview";
import { HOUR, resetBrowser, serve, signedIn } from "./support";
import type { Reply } from "./support";

/**
 * The ticket page's Reviews card and Home's Needs your review (docs/how-it-works.md,
 * "Reviewers"): a reviewer's Approve, Request changes and Comment; the ticket's person's Ask for
 * review; Sign in again where Autopilot cannot act as the person; the server's words as they are.
 */

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HEAD = "a".repeat(40);
const KEY = "ENG-902";

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

const ME: Session = { login: "sample-dev", name: "Sample Dev", avatarUrl: null, role: "member" };

/** The ticket's page, only as far as the card reads it: one open pull request. */
const detail = { key: KEY, repos: [{ repo: "backend", pull: { repo: "example-org/backend", number: 31, url: "https://example.com/pull/31", state: "open" } }] } as unknown as FeatureDetail;

function pull(over: Partial<PullReviewing> = {}): PullReviewing {
  return {
    repo: "example-org/backend",
    number: 31,
    url: "https://example.com/pull/31",
    headSha: HEAD,
    author: null,
    asked: ["sample-dev"],
    reviews: [{ login: "qa-tester", state: "approved", commit: "b".repeat(12), current: false, at: ago(6 * HOUR) }],
    canReview: true,
    cannot: null,
    yours: null,
    changesStart: true,
    canAsk: false,
    ...over,
  };
}

function reviewing(over: Partial<FeatureReviewing> = {}): FeatureReviewing {
  return { key: KEY, viewer: "reviewer", owner: "sample-approver", pulls: [pull()], actAs: "ok", askable: [], generatedAt: ago(0), ...over };
}

function open(routes: Record<string, Reply | Reply[]>) {
  signedIn();
  const calls = serve(routes);
  render(
    <ResourceProvider>
      <SignedInProvider value={ME}>
        <ReviewingCard detail={detail} />
      </SignedInProvider>
    </ResourceProvider>,
  );
  return calls;
}

const posted = (calls: ReturnType<typeof serve>, path: string) =>
  calls.filter((call) => call.method === "POST" && call.url === path).map((call) => JSON.parse(call.body ?? "null") as Record<string, unknown>);

describe("the Reviews card, for a reviewer", () => {
  it("offers Approve, Request changes and Comment, and approves the commit the page showed", async () => {
    const approved = pull({ reviews: [{ login: "sample-dev", state: "approved", commit: HEAD.slice(0, 12), current: true, at: ago(0) }], yours: { login: "sample-dev", state: "approved", commit: HEAD.slice(0, 12), current: true, at: ago(0) } });
    const calls = open({
      [`GET /api/features/${KEY}/reviewing`]: [{ status: 200, body: reviewing() }, { status: 200, body: reviewing({ pulls: [approved] }) }],
      [`POST /api/features/${KEY}/review`]: { status: 200, body: { reviewed: true } },
    });
    expect(await screen.findByRole("heading", { name: "Reviews" })).toBeTruthy();
    expect(screen.getByText(/You review this ticket/)).toBeTruthy();
    expect(screen.getByText("qa-tester approved")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Request changes on backend #31" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment on backend #31" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve backend #31" }));
    expect(await screen.findByText("You approved backend #31.")).toBeTruthy();
    expect(posted(calls, `/api/features/${KEY}/review`)).toEqual([{ repo: "example-org/backend", number: 31, sha: HEAD, event: "approve", text: "" }]);
    // Read again: it says so, and Approve is not offered for the same commit.
    expect(await screen.findByText("You approved this commit.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve backend #31" })).toBeNull();
  });

  it("sends Request changes with what to change, and says the agent starts on it", async () => {
    const calls = open({
      [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: reviewing() },
      [`POST /api/features/${KEY}/review`]: { status: 200, body: { reviewed: true, started: true } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Request changes on backend #31" }));
    expect(screen.getByText(/The agent starts on it with your words/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "Count pages from one." } });
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(await screen.findByText(/the agent is making the changes with your words\. sample-approver is told\./)).toBeTruthy();
    const [sent] = posted(calls, `/api/features/${KEY}/review`);
    expect(sent).toMatchObject({ event: "changes", text: "Count pages from one.", sha: HEAD });
    expect(typeof sent?.key).toBe("string");
  });

  it("says before the press that the agent does not start for someone who cannot write, and the server's words after", async () => {
    open({
      [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: reviewing({ pulls: [pull({ changesStart: false })] }) },
      [`POST /api/features/${KEY}/review`]: { status: 200, body: { reviewed: true, started: false, agent: REVIEW_WORDS.writersOnly } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Request changes on backend #31" }));
    expect(screen.getByText(`It goes to GitHub as your review, in your name. ${REVIEW_WORDS.writersOnly}`)).toBeTruthy();
    expect(screen.queryByText(/The agent starts on it/)).toBeNull();
    fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "Count pages from one." } });
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(await screen.findByText(`Your review is on GitHub. ${REVIEW_WORDS.writersOnly}`)).toBeTruthy();
    expect(screen.queryByText(/the agent is making the changes/)).toBeNull();
  });

  it("shows the server's words when the commit moved, and Sign in again where Autopilot cannot act as them", async () => {
    open({
      [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: reviewing() },
      [`POST /api/features/${KEY}/review`]: { status: 409, body: { error: REVIEW_WORDS.moved, refused: true } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Approve backend #31" }));
    expect(await screen.findByText(`Not approved. ${REVIEW_WORDS.moved}`)).toBeTruthy();
    cleanup();
    open({ [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: reviewing({ actAs: "not_connected" }) } });
    expect(await screen.findByText(ACT_AS_WORDS.not_connected)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again to review" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve backend #31" })).toBeNull();
  });

  it("offers the author of the pull request no review, and says why", async () => {
    open({ [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: reviewing({ pulls: [pull({ canReview: false, cannot: REVIEW_WORDS.author })] }) } });
    expect(await screen.findByText(REVIEW_WORDS.author)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve backend #31" })).toBeNull();
  });
});

describe("the Reviews card, for the ticket's person", () => {
  it("offers no review, and asks the people picked, but never whoever opened it", async () => {
    const owner = reviewing({
      viewer: "owner",
      pulls: [pull({ canReview: false, canAsk: true, author: "web-dev" })],
      askable: ["backend-dev", "qa-tester", "web-dev"].map((login) => ({ login, avatarUrl: null })),
    });
    const calls = open({
      [`GET /api/features/${KEY}/reviewing`]: { status: 200, body: owner },
      [`POST /api/features/${KEY}/ask-review`]: [
        { status: 409, body: { error: "Review cannot be requested from more than one reviewer on this plan.", refused: true } },
        { status: 200, body: { asked: ["backend-dev"] } },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Ask for review of backend #31" }));
    expect(screen.queryByRole("button", { name: "Approve backend #31" })).toBeNull();
    const picker = screen.getByRole("group", { name: "Ask for review of backend #31" });
    expect(within(picker).queryByText("web-dev")).toBeNull();
    fireEvent.click(within(picker).getByLabelText("backend-dev"));
    fireEvent.click(within(picker).getByRole("button", { name: "Ask 1 person" }));
    // GitHub's own refusal, in its words.
    expect(await screen.findByText("Review cannot be requested from more than one reviewer on this plan.")).toBeTruthy();
    fireEvent.click(within(picker).getByRole("button", { name: "Ask 1 person" }));
    expect(await screen.findByText("Asked backend-dev to review backend #31.")).toBeTruthy();
    expect(posted(calls, `/api/features/${KEY}/ask-review`)).toEqual([
      { repo: "example-org/backend", number: 31, people: ["backend-dev"] },
      { repo: "example-org/backend", number: 31, people: ["backend-dev"] },
    ]);
  });
});

describe("Home's Needs your review", () => {
  const ask = (over: Partial<ReviewAsk> = {}): ReviewAsk => ({
    id: "review:example-org/backend#31",
    ticketKey: KEY,
    ticketTitle: "Paginate the audit log",
    repo: "example-org/backend",
    number: 31,
    url: "https://example.com/pull/31",
    from: null,
    team: null,
    again: false,
    since: ago(5 * HOUR),
    ...over,
  });

  it("lists each review asked, with how, and leads to the ticket's page", () => {
    render(<NeedsReview reviews={[ask(), ask({ id: "review:example-org/web#12", ticketKey: "ENG-901", repo: "example-org/web", number: 12, team: "web", again: true })]} now={Date.now()} />);
    expect(screen.getByRole("heading", { name: "Needs your review" })).toBeTruthy();
    expect(screen.getByText("2 pull requests waiting, longest first")).toBeTruthy();
    expect(screen.getByText("Asked of you by name.")).toBeTruthy();
    expect(screen.getByText("Asked of the web team, you among them.")).toBeTruthy();
    expect(screen.getByText("A new commit since your review")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Review" }).map((link) => link.getAttribute("href"))).toEqual(["/features/ENG-902", "/features/ENG-901"]);
  });

  it("is not there with none", async () => {
    const { container } = render(<NeedsReview reviews={[]} now={Date.now()} />);
    await waitFor(() => expect(container.textContent).toBe(""));
  });
});
