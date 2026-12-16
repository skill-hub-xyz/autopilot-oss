// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider, useResource } from "../src/api/resource";
import { STAMP_EVERY_MS, STAMP_PATH, STAMP_RETRY_MS, useStamp } from "../src/api/stamp";
import { NOW, resetBrowser, signedIn } from "./support";

/**
 * The change stamp, as an open page follows it (src/api/stamp.ts): how often it asks, what a
 * move does to the regions on screen, and what it does on a server that knows no stamp.
 */

/**
 * A server with a stamp the test moves, and one thing to read whose answer is how often it
 * changed. `looks` and `reads` are when each was asked for, in seconds from the start.
 */
function server() {
  const looks: number[] = [];
  const reads: number[] = [];
  const state = { stamp: null as string | null, status: 200, version: 0 };
  const sec = () => (Date.now() - NOW) / 1000;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const answer = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (String(input) === STAMP_PATH) {
        looks.push(sec());
        return state.status === 200 ? answer(200, { stamp: state.stamp }) : answer(state.status, { error: "not found" });
      }
      return answer(404, { error: "not found" });
    }),
  );
  return {
    looks,
    reads,
    state,
    /** Something changes what the screen shows, and the server moves its stamp. */
    change: () => {
      state.version += 1;
      state.stamp = `stamp-${state.version}`;
    },
    load: async () => {
      reads.push(sec());
      return state.version;
    },
  };
}

function Follower() {
  useStamp();
  return null;
}

function Region({ load, refreshMs }: { load: () => Promise<number>; refreshMs?: number }) {
  const got = useResource("/api/thing", load, { refreshMs });
  return <p data-testid="thing">{got.error !== null ? `failed: ${got.error}` : String(got.data)}</p>;
}

const shown = () => screen.getByTestId("thing").textContent;

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => {});
};
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1_000) {
    await act(async () => {
      vi.advanceTimersByTime(Math.min(1_000, left));
    });
    await settle();
  }
};

let hidden = false;
async function tab(to: "hidden" | "visible") {
  hidden = to === "hidden";
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await settle();
}

async function open(made: ReturnType<typeof server>, refreshMs?: number) {
  render(
    <ResourceProvider>
      <Follower />
      <Region load={made.load} refreshMs={refreshMs} />
    </ResourceProvider>,
  );
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
  signedIn();
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("a page that follows the change stamp", () => {
  it("asks for it when the app is shown and every 3 seconds, and reads nothing again while it stands", async () => {
    const made = server();
    made.change();
    await open(made);
    expect(STAMP_EVERY_MS).toBe(3_000);
    // The first stamp it sees is where it starts from: nothing has moved.
    expect(made.looks).toEqual([0]);
    expect(made.reads).toEqual([0]);
    await pass(12_000);
    expect(made.looks).toEqual([0, 3, 6, 9, 12]);
    expect(made.reads).toEqual([0]);
  });

  it("reads what is on screen again when the stamp has moved, within 3 seconds", async () => {
    const made = server();
    await open(made);
    expect(shown()).toBe("0");
    await pass(4_000);
    // Something changes elsewhere: another tab, Linear, a run. The first move ever counts too.
    made.change();
    expect(shown()).toBe("0");
    await pass(2_000);
    expect(made.reads).toEqual([0, 6]);
    expect(shown()).toBe("1");
    // And again at the next move, not before.
    await pass(6_000);
    expect(made.reads).toEqual([0, 6]);
    made.change();
    await pass(3_000);
    expect(made.reads).toEqual([0, 6, 15]);
    expect(shown()).toBe("2");
  });

  it("reads once, however often the stamp moved between two looks", async () => {
    const made = server();
    await open(made);
    await pass(1_000);
    for (let i = 0; i < 5; i++) made.change();
    await pass(2_000);
    expect(made.reads).toEqual([0, 3]);
    expect(shown()).toBe("5");
    await pass(9_000);
    expect(made.reads).toEqual([0, 3]);
  });

  it("asks nothing in a background tab, and at once when the tab is looked at again", async () => {
    const made = server();
    await open(made);
    await tab("hidden");
    made.change();
    await pass(20_000);
    expect(made.looks).toEqual([0]);
    expect(made.reads).toEqual([0]);
    await tab("visible");
    expect(made.looks).toEqual([0, 20]);
    expect(shown()).toBe("1");
    // And goes on every 3 seconds from then.
    await pass(6_000);
    expect(made.looks).toEqual([0, 20, 23, 26]);
  });

  it("says nothing on a server that knows no stamp: it asks again in half a minute, and the regions read on their timers", async () => {
    const made = server();
    made.state.status = 404;
    await open(made, 15_000);
    await pass(60_000);
    expect(STAMP_RETRY_MS).toBe(30_000);
    expect(made.looks).toEqual([0, 30, 60]);
    // The region's own timer is all there is, as before there was a stamp.
    expect(made.reads).toEqual([0, 15, 30, 45, 60]);
    expect(shown()).toBe("0");
    expect(document.body.textContent).toBe("0");

    // The server learns the stamp, as after a deploy: the page follows it from the next look.
    made.state.status = 200;
    made.change();
    await pass(30_000);
    expect(made.looks.slice(3)).toEqual([90]);
    await pass(3_000);
    made.change();
    await pass(3_000);
    expect(made.looks.slice(3)).toEqual([90, 93, 96]);
    // The move shows at the look that finds it, not at the region's next turn.
    expect(made.reads.at(-1)).toBe(96);
    expect(shown()).toBe("2");
  });

  it("goes on from the stamp it knew when one look fails", async () => {
    const made = server();
    made.change();
    await open(made);
    made.state.status = 503;
    await pass(3_000);
    made.state.status = 200;
    made.change();
    // The look that failed is tried again half a minute later, and finds the move.
    await pass(29_000);
    expect(made.reads).toEqual([0]);
    await pass(1_000);
    expect(made.looks).toEqual([0, 3, 33]);
    expect(made.reads).toEqual([0, 33]);
    expect(shown()).toBe("2");
  });
});
