import { useEffect } from "react";
import { apiGet } from "./client";
import { useResourceCache } from "./resource";

/**
 * The change stamp, as an open page follows it. The server keeps one small mark that it moves
 * whenever something changes what the screens show: a person's action in any tab or on any
 * device, a ticket Linear says changed, a run that starts, asks or ends (the API's stamp.ts).
 * The page asks for the mark every few seconds while it is looked at, and when the mark is
 * another than the one it saw last, what is on screen reads again, once, however many times
 * the mark moved in between. So a screen shows a change it did not make itself within a few
 * seconds, without asking for its whole data again and again.
 *
 * The regions' own timers go on as before (api/resource.tsx): they are what a page has on a
 * server that knows no stamp, in the sample app, and for what never reaches the server, such as
 * a pull request's check that ends. A stamp that cannot be read is no error: it is asked for
 * again later, and nothing is said.
 */

/** How often the stamp is asked for while the tab is looked at. */
export const STAMP_EVERY_MS = 3_000;
/** After it could not be read: how long until it is asked for again. */
export const STAMP_RETRY_MS = 30_000;
/** An answer that has not come by then is given up. */
const STAMP_GIVE_UP_MS = 10_000;

/** The address the server tells its stamp at. */
export const STAMP_PATH = "/api/stamp";

interface StampAnswer {
  /** Null: nothing has moved it yet. */
  stamp: string | null;
}

function isStamp(body: unknown): body is StampAnswer {
  if (typeof body !== "object" || body === null) return false;
  const { stamp } = body as { stamp?: unknown };
  return stamp === null || typeof stamp === "string";
}

/**
 * Follows the stamp for the signed-in app: call it once, in the frame. A tab in the background
 * asks nothing, and asks at once when it is looked at again.
 */
export function useStamp(): void {
  const cache = useResourceCache();
  useEffect(() => {
    if (cache === null) return;
    let live = true;
    let asking = false;
    let timer: number | undefined;
    // The stamp seen last. Undefined: none yet, so the first one read moves nothing.
    let seen: string | null | undefined;

    const look = async (): Promise<void> => {
      window.clearTimeout(timer);
      if (!live || asking || document.visibilityState !== "visible") return;
      asking = true;
      let pause = STAMP_EVERY_MS;
      try {
        const { stamp } = await apiGet(STAMP_PATH, isStamp, AbortSignal.timeout(STAMP_GIVE_UP_MS));
        // Something changed since the last look, once or many times: one read of what is on screen.
        if (live && seen !== undefined && stamp !== seen) cache.changed();
        seen = stamp;
      } catch {
        // A server from before the stamp, the sample app, a bucket that did not answer, a lost
        // connection: the regions' timers do the work meanwhile. A session that ended takes
        // the frame away, and this with it.
        pause = STAMP_RETRY_MS;
      } finally {
        asking = false;
      }
      if (live) timer = window.setTimeout(() => void look(), pause);
    };

    const lookedAt = () => void look();
    document.addEventListener("visibilitychange", lookedAt);
    void look();
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", lookedAt);
    };
  }, [cache]);
}
