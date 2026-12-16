// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShellRepo } from "../src/api/types";
import { columnKeys, repoName } from "../src/lib/repos";
import { resetBrowser, signedIn } from "./support";

/**
 * The names the pages give the repositories: Settings, Repositories', which the frame's data
 * brings. The sample is what the README's pictures show: there every name is example-org's.
 */

const REPOS: ShellRepo[] = [
  { key: "api", repo: "acme/api", name: "api", kind: "backend", prefix: "[API]" },
  { key: "shop", repo: "acme/storefront", name: "storefront", kind: "web", prefix: null },
];

/** The test repositories' names: none of them may show on sample data. */
const REAL = ["acme/", "storefront"];

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("the repositories' names", () => {
  it("are those Settings has, by short name", () => {
    expect(repoName(REPOS, "shop")).toBe("storefront");
    expect(repoName(REPOS, "api")).toBe("api");
    expect(repoName(REPOS, "elsewhere")).toBeNull();
    expect(repoName(REPOS, null)).toBeNull();
    expect(repoName([], "api")).toBeNull();
  });

  it("give a table a column for each, then for any other a row still names", () => {
    expect(columnKeys(REPOS, [])).toEqual(["api", "shop"]);
    expect(columnKeys(REPOS, ["shop", "gone", "api", "gone"])).toEqual(["api", "shop", "gone"]);
    expect(columnKeys([], ["web"])).toEqual(["web"]);
  });
});

describe("sample data names no real repository", () => {
  it("on the Send sheet", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    signedIn();
    const { SendSheet } = await import("../src/screens/send/SendSheet");
    render(<SendSheet ticketKey="ENG-934" onStarted={() => {}} />);
    // The sample answers after a moment, as a server does.
    const steps = within(await screen.findByRole("list", {}, { timeout: 5000 })).getAllByRole("listitem");
    expect(steps[0]?.textContent).toBe(
      "Claude Code works on the ticket in backend, in a worker of its own, as a session you can follow on this page.",
    );
    for (const name of REAL) expect(document.body.textContent).not.toContain(name);
  });

  it("on New task's choice of repository", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    signedIn();
    const { BLANK_ASK, Composer } = await import("../src/screens/new-task/Composer");
    render(<Composer ask={BLANK_ASK} busy={false} error={null} onChange={() => {}} onDraft={() => {}} />);
    await settle();

    const choices = screen.getAllByRole("radio").map((choice) => choice.closest("label")?.textContent);
    expect(choices).toEqual(["Autopilot picks", "backend", "mobile", "web"]);
    for (const name of REAL) expect(document.body.textContent).not.toContain(name);
  });
});
