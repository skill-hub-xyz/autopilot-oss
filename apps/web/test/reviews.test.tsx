// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { PullFindings, ReviewCard, ShownFinding } from "@autopilot/core/screens";
import type { FeatureDetail, RunEvent } from "../src/api/types";
import { CodeReview, openFindingsOf, reviewedByLine } from "../src/screens/feature/CodeReview";
import { MergeConfirm } from "../src/screens/feature/MergeConfirm";
import type { Conflicts } from "../src/screens/feature/conflicts";
import { Activity } from "../src/screens/run/Activity";
import { ReviewCardRow } from "../src/screens/run/ReviewCard";

/** Reviews by role on the run page, the ticket page's Code review, and Merge's confirm. */

afterEach(cleanup);

const FROM = "2026-12-11T10:00:00.000Z";
const SHA = "a".repeat(40);

const shown = (id: string, severity: ShownFinding["severity"], title: string, change: Partial<ShownFinding> = {}): ShownFinding => ({
  id,
  severity,
  dimension: "bugs",
  title,
  place: "src/orders/cancel.ts:42",
  ...change,
});

const event = (change: Partial<RunEvent>): RunEvent => ({
  v: 1,
  seq: 1,
  ts: "2026-12-11T10:05:00.000Z",
  runId: "0123456789ab",
  phase: 5,
  kind: "review",
  title: "Codex asked for changes",
  doing: "",
  ...change,
});

const card = (change: Partial<ReviewCard> = {}): ReviewCard => ({
  role: "code",
  by: "Codex · High effort",
  rubric: "ap-feature",
  round: 1,
  findings: [shown("F1", "critical", "The token is logged"), shown("F2", "medium", "A long function", { dimension: "architecture", place: "" })],
  more: 0,
  ...change,
});

const drawn = (e: RunEvent, c: ReviewCard) =>
  render(
    <ol>
      <ReviewCardRow event={e} card={c} from={FROM} />
    </ol>,
  );

describe("a review card on the run page", () => {
  it("draws its title, Codex's word, and each finding's severity, area, title and place", () => {
    drawn(event({ verdict: "changes", round: 2, note: "Two things to fix." }), card({ round: 2, more: 3 }));
    expect(screen.getByText("Code review by Codex · High effort, second round")).toBeTruthy();
    expect(screen.getByText("Codex asked for changes")).toBeTruthy();
    const rows = screen.getAllByRole("listitem").filter((row) => row.classList.contains("review-finding"));
    expect(rows.map((row) => row.textContent)).toEqual(["CriticalBugsThe token is loggedsrc/orders/cancel.ts:42", "MediumArchitectureA long function"]);
    expect(within(rows[0]!).getByText("Critical").closest(".status")?.getAttribute("data-tone")).toBe("error");
    expect(within(rows[1]!).getByText("Medium").closest(".status")?.getAttribute("data-tone")).toBe("attention");
    expect(screen.getByText("src/orders/cancel.ts:42").tagName).toBe("CODE");
    expect(screen.getByText("and 3 more")).toBeTruthy();
    expect(screen.getByText("Two things to fix.")).toBeTruthy();
  });

  it("names a plan review, and says when it found nothing", () => {
    drawn(event({ phase: 2, title: "Codex approved the plan", verdict: "approved" }), card({ role: "plan", findings: [] }));
    expect(screen.getByText("Plan review by Codex · High effort")).toBeTruthy();
    expect(screen.getByText("Codex approved the plan").closest(".status")?.getAttribute("data-tone")).toBe("success");
    expect(screen.getByText("The review found nothing to report.")).toBeTruthy();
    expect(screen.queryByText(/more$/)).toBeNull();
  });

  it("ends each row of the settled card with what became of it, and shows no verdict", () => {
    const settled = card({
      settled: true,
      round: 2,
      findings: [
        shown("F1", "high", "The refund is sent twice", { outcome: "fixed" }),
        shown("F2", "critical", "The token is logged", { outcome: "argued", reason: "Only the last four characters are logged." }),
        shown("F3", "high", "No limit on retries", { outcome: "left", reason: "The review found it again after the author answered it." }),
        shown("F4", "low", "A name", { outcome: "left" }),
        shown("F5", "high", "A race", { outcome: "fixed", unchecked: true }),
      ],
    });
    drawn(event({ kind: "note", title: "What became of the code review's findings" }), settled);
    expect(screen.getByText("What became of the code review's findings")).toBeTruthy();
    expect(document.querySelector(".review-card__verdict")).toBeNull();
    expect([...document.querySelectorAll(".review-finding__outcome")].map((each) => each.textContent)).toEqual([
      "Fixed",
      "Argued: Only the last four characters are logged.",
      "Left: The review found it again after the author answered it.",
      "Left",
      "Fixed (not checked again: the next review did not run)",
    ]);
  });
});

describe("the run's activity", () => {
  const runOf = (events: RunEvent[]) =>
    render(
      <Activity
        run={{ runId: "0123456789ab", startedAt: FROM } as never}
        events={{ runId: "0123456789ab", events, at: Date.parse(FROM), done: true, missing: null, error: null } as never}
        state="done"
        transcript={{ now: { step: "idle" }, get: () => undefined }}
        now={Date.parse(FROM)}
      />,
    );

  it("draws an event with a card as the card, and one without as before", () => {
    runOf([
      event({ seq: 1, verdict: "changes", reviewCard: card() }),
      event({ seq: 2, kind: "note", title: "Codex did not review the change", note: "No Codex API key is set.", bad: true }),
      event({ seq: 3, title: "Codex approved the change", verdict: "approved" }),
    ]);
    expect(screen.getByText("Code review by Codex · High effort")).toBeTruthy();
    const plain = screen.getByText("Codex did not review the change").closest("li")!;
    expect(plain.classList.contains("review-card")).toBe(false);
    expect(plain.hasAttribute("data-bad")).toBe(true);
    expect(within(plain).getByText("No Codex API key is set.")).toBeTruthy();
    expect(screen.getByText("Codex approved the change").closest("li")!.classList.contains("review-card")).toBe(false);
  });
});

/* ------------------------------------------------------------------ the ticket page */

const findings = (change: Partial<PullFindings> = {}): PullFindings => ({
  by: "Codex · High effort",
  rubric: "ap-feature",
  rounds: 2,
  didNotRun: null,
  findings: [shown("F2", "medium", "A long function", { outcome: "left" }), shown("F1", "high", "No limit on retries", { outcome: "left" })],
  open: 1,
  at: FROM,
  sha: SHA,
  ...change,
});

const row = (found: PullFindings | null | undefined, headSha = SHA, number = 14) =>
  ({
    repo: "web",
    pull: { repo: "example-org/web", number, headSha, state: "open" },
    evidence: { checksStale: false, summary: null, ran: null, checks: [], screens: [], codex: null, notDone: [], ...(found === undefined ? {} : { findings: found }) },
  }) as unknown as FeatureDetail["repos"][number];

describe("the ticket page's Code review", () => {
  it("says who reviewed with which rubric, and lists the findings worst first with what became of them", () => {
    render(<CodeReview row={row(findings())} />);
    expect(screen.getByText("Code review")).toBeTruthy();
    expect(screen.getByText("Codex · High effort, with ap-feature's rubric, 2 reviews")).toBeTruthy();
    expect([...document.querySelectorAll(".review-finding__title")].map((each) => each.textContent)).toEqual(["No limit on retries", "A long function"]);
    expect(screen.getAllByText("Left")).toHaveLength(2);
    expect(screen.queryByText("The pull request has moved on since this review.")).toBeNull();
    expect(reviewedByLine({ by: "Codex · Low effort", rubric: "ap-feature", rounds: 1 })).toBe("Codex · Low effort, with ap-feature's rubric, 1 review");
  });

  it("says when the pull request has moved on since the review", () => {
    render(<CodeReview row={row(findings(), "b".repeat(40))} />);
    expect(screen.getByText("The pull request has moved on since this review.")).toBeTruthy();
  });

  it("says No review with the reason when none ran", () => {
    render(<CodeReview row={row(findings({ rounds: 0, didNotRun: "No Codex API key is set.", findings: [], open: 0 }))} />);
    expect(screen.getByText("No review")).toBeTruthy();
    expect(screen.getByText("No Codex API key is set.")).toBeTruthy();
    expect(screen.queryByText(/rubric/)).toBeNull();
  });

  it("draws nothing for a pull request no run reviewed", () => {
    const { container: none } = render(<CodeReview row={row(null)} />);
    const { container: old } = render(<CodeReview row={row(undefined)} />);
    expect([none.innerHTML, old.innerHTML]).toEqual(["", ""]);
  });
});

describe("Merge's confirm", () => {
  const conflicts = { fixFirst: [], joins: [], pick: { model: "claude-sonnet-5-5", effort: "high" }, setPick: () => undefined } as unknown as Conflicts;
  const confirm = (open: number) =>
    render(
      <MergeConfirm
        merges={[{ repo: "example-org/web", number: 14, sha: SHA }]}
        conflicts={conflicts}
        merging={false}
        onMerge={() => undefined}
        onCancel={() => undefined}
        boxRef={() => undefined}
        openFindings={open}
      />,
    );

  it("says while critical or high findings are open, and Merge stays on offer", () => {
    confirm(2);
    expect(screen.getByText("2 critical or high findings from the code review are still open.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Merge now" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says nothing of findings when none is open", () => {
    confirm(0);
    expect(screen.queryByText(/from the code review/)).toBeNull();
  });

  it("counts the open findings of the pull requests merged, and of no other", () => {
    const detail = { repos: [row(findings({ open: 2 })), row(findings({ open: 1 }), SHA, 15), row(null, SHA, 16)] } as unknown as FeatureDetail;
    expect(openFindingsOf(detail, [{ repo: "example-org/web", number: 14 }])).toBe(2);
    expect(openFindingsOf(detail, [{ repo: "Example-Org/web", number: 14 }, { repo: "example-org/web", number: 15 }, { repo: "example-org/web", number: 16 }])).toBe(3);
    expect(openFindingsOf(detail, [])).toBe(0);
  });
});

describe("the sample reviews", () => {
  it("read as the page reads a run's events, cards and all", async () => {
    const { readRunEvent } = await import("@autopilot/core/screens");
    const { REVIEWS_SAMPLES } = await import("../src/sample/reviews");
    const route = REVIEWS_SAMPLES.find((each) => each.path === "/api/runs/7b1c2d3e4f50/events")!;
    const answered = await route.answer({ params: {}, query: new URLSearchParams(), body: undefined, scenario: null });
    const events = (answered.body as { events: unknown[] }).events.map((each) => readRunEvent(each));
    expect(events.every((each) => each !== null)).toBe(true);
    const cards = events.flatMap((each) => (each?.reviewCard ? [each.reviewCard] : []));
    expect(cards.map((each) => [each.role, each.round, each.findings.length, each.settled === true])).toEqual([
      ["plan", 1, 2, false],
      ["plan", 2, 0, false],
      ["code", 1, 5, false],
      ["code", 2, 1, false],
      ["code", 2, 5, true],
    ]);
  });
});

describe("the sample request for changes", () => {
  it("has a ticket whose findings ticked to begin with go as two comments, and all of them go", async () => {
    const { DEVELOPMENT_SAMPLES } = await import("../src/sample/development");
    const { withSampleReviews } = await import("../src/sample/reviews");
    const { openFindingsOn, notFitting, tickedFindings } = await import("../src/screens/feature/RequestChanges");
    const { fitRequested } = await import("@autopilot/core/screens");
    const route = withSampleReviews(DEVELOPMENT_SAMPLES).find((each) => each.method === "GET" && each.path === "/api/features/:key")!;
    const answered = await route.answer({ params: { key: "ENG-911" }, query: new URLSearchParams(), body: undefined, scenario: "long-review" });
    const groups = openFindingsOn(answered.body as FeatureDetail);
    const ticked = tickedFindings(groups, {});
    expect(ticked).toEqual([{ repo: "example-org/web", pull: 14, review: "7b1c2d3e4f50", ids: ["F2", "F3"] }]);
    expect(notFitting(groups, {}, 0)).toBe(0);
    const sized = groups.map((group) => ({
      ...group,
      findings: group.findings.filter((finding) => ticked[0]!.ids.includes(finding.id)).map((finding) => ({ ...finding, size: group.sizes![finding.id]! })),
    }));
    expect(fitRequested(0, sized).parts).toBe(2);
  });
});
