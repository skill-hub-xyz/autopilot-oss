import { useEffect, useState, useSyncExternalStore } from "react";

const TICK_MS = 30_000;

/** The current time, refreshed often enough that an age on screen is never far off. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, TICK_MS);
    // A tab in the background runs its timers late. Catch up when it is looked at again.
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}

let narrow: MediaQueryList | null = null;

// The breakpoint is a size, so it lives in tokens.css with the others and is read from there.
function narrowQuery(): MediaQueryList | null {
  if (narrow !== null || typeof window.matchMedia !== "function") return narrow;
  const width = getComputedStyle(document.documentElement)
    .getPropertyValue("--breakpoint-full")
    .trim();
  if (width !== "") narrow = window.matchMedia(`(width < ${width})`);
  return narrow;
}

function subscribeToWidth(listener: () => void): () => void {
  const query = narrowQuery();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}

function isNarrow(): boolean {
  return narrowQuery()?.matches ?? false;
}

/** True when the window is narrower than the full layout needs. */
export function useNarrowLayout(): boolean {
  return useSyncExternalStore(subscribeToWidth, isNarrow);
}

/** Sets the browser tab's title while a screen is shown. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}
