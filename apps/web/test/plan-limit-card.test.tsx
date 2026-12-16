// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { readPlanLimitView, type LimitReading, type PlanLimitView } from "@autopilot/core/screens";
import { PlanLimitBody, nearLimitWords, readingAgeWords } from "../src/screens/runners/PlanLimitCard";
import { samplePlanLimit } from "../src/sample/plan-limit";

/**
 * Runners' "Claude plan's limit" and the Send sheet's one line (PlanLimitCard.tsx): one meter per
 * window the reading has, never one it lacks; "Reset" for a window whose reset has passed; plain
 * words with no reading; nothing at all when paid by the token. Every figure is made up.
 */

afterEach(cleanup);

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const MIN = 60_000;

const reading = (windows: LimitReading["windows"]): LimitReading => ({ at: NOW - 20 * MIN, status: "allowed", limiting: null, windows });
const view = (r: LimitReading | null): PlanLimitView => ({ billing: "subscription", reading: r, read: true, from: null, fresh: { state: "idle", at: null, failed: null } });

describe("the Claude plan's limit card", () => {
  it("draws one meter per window the reading has, with its share and how old the reading is", () => {
    render(<PlanLimitBody view={view(reading([{ name: "seven_day", share: 0.41, resetsAt: NOW + 2 * 86_400_000, status: "allowed" }]))} now={NOW} />);
    const meters = screen.getAllByRole("meter");
    expect(meters).toHaveLength(1);
    expect(meters[0]!.getAttribute("aria-label")).toBe("Weekly limit");
    expect(meters[0]!.getAttribute("aria-valuenow")).toBe("41");
    expect(screen.getByText("41% used")).toBeTruthy();
    expect(screen.queryByText("Five-hour")).toBeNull();
    expect(screen.getByText(/^As of the last run, 20 min ago\./)).toBeTruthy();
  });

  it("says Reset, never a stale share, for a window whose reset has passed", () => {
    render(<PlanLimitBody view={view(reading([{ name: "five_hour", share: 0.97, resetsAt: NOW - 5 * MIN, status: "allowed_warning" }]))} now={NOW} />);
    expect(screen.getByText("Reset")).toBeTruthy();
    expect(screen.queryByText(/97%/)).toBeNull();
    expect(screen.getByRole("meter").getAttribute("aria-valuenow")).toBe("0");
  });

  it("says so in plain words when no run has read it, or it could not be read, and shows nothing when paid by the token", () => {
    const { container, rerender } = render(<PlanLimitBody view={view(null)} now={NOW} />);
    expect(container.textContent).toContain("No run has read the plan's limit yet.");
    rerender(<PlanLimitBody view={{ billing: "subscription", reading: null, read: false, from: null, fresh: { state: "idle", at: null, failed: null } }} now={NOW} />);
    expect(container.textContent).toContain("could not be read");
    rerender(<PlanLimitBody view={{ billing: "tokens", reading: null, read: true, from: null, fresh: { state: "idle", at: null, failed: null } }} now={NOW} />);
    expect(container.textContent).toBe("");
  });

  it("says a share it was not given as not given, with no bar", () => {
    render(<PlanLimitBody view={view(reading([{ name: "five_hour", share: null, resetsAt: NOW + MIN, status: "allowed" }]))} now={NOW} />);
    expect(screen.getByText("Share not given")).toBeTruthy();
  });

  it("says the age as a person would", () => {
    expect(readingAgeWords(NOW - 2_000, NOW)).toBe("As of the last run, just now");
    expect(readingAgeWords(NOW - 3 * 3_600_000, NOW)).toBe("As of the last run, 3 h ago");
  });
});

describe("the Send sheet's line", () => {
  it("is said only from 90% used, for the fullest window that has not reset since", () => {
    expect(nearLimitWords(view(reading([{ name: "seven_day", share: 0.89, resetsAt: NOW + MIN, status: "allowed" }])), NOW)).toBeNull();
    const line = nearLimitWords(view(reading([{ name: "seven_day", share: 0.92, resetsAt: NOW + 3_600_000, status: "allowed_warning" }])), NOW)!;
    expect(line).toMatch(/^The plan's weekly limit is 92% used and resets today at .+\. A run that reaches it waits and carries on by itself\.$/);
    expect(nearLimitWords(view(reading([{ name: "five_hour", share: 0.99, resetsAt: NOW - MIN, status: "allowed" }])), NOW)).toBeNull();
    expect(nearLimitWords({ billing: "tokens", reading: null, read: true, from: null, fresh: { state: "idle", at: null, failed: null } }, NOW)).toBeNull();
    expect(nearLimitWords(null, NOW)).toBeNull();
  });
});

describe("the sample", () => {
  it("answers in the server's shape for every case, and only the near case says the line", () => {
    for (const scenario of [null, "near", "weekly", "reset", "empty", "unread", "tokens"]) {
      const answer = samplePlanLimit(scenario, NOW);
      expect(readPlanLimitView(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
      expect(nearLimitWords(answer, NOW) !== null).toBe(scenario === "near");
    }
    expect(samplePlanLimit("weekly", NOW).reading!.windows.map((one) => one.name)).toEqual(["seven_day"]);
  });
});
