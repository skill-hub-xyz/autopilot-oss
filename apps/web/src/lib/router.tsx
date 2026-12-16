/**
 * A path-based router small enough to read in one go: the address bar is the state,
 * `history.pushState` changes it, and Back and Forward arrive as `popstate`. Each page opened
 * from another page of the app remembers which one, so that its own way back can say where it
 * leads (cameFrom, goBack).
 */
import { useSyncExternalStore } from "react";
import type { AnchorHTMLAttributes, MouseEvent } from "react";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

function currentPath(): string {
  return window.location.pathname;
}

/** The path in the address bar, kept up to date. */
export function usePath(): string {
  return useSyncExternalStore(subscribe, currentPath);
}

/** What an address's named parts hold, such as `key` in /features/:key. */
export type Params = Readonly<Record<string, string>>;

/** What a named part may hold: a ticket key, a run's id. Never dots alone, never a slash. */
const PARAM = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;

/**
 * The named parts of a path that fits the pattern, decoded; null when it does not fit.
 * A trailing slash is the same address without it.
 */
export function matchRoute(pattern: string, path: string): Params | null {
  const trim = (value: string) => (value.length > 1 ? value.replace(/\/+$/, "") : value);
  const want = trim(pattern).split("/");
  const have = trim(path).split("/");
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const expected = want[i] ?? "";
    const given = have[i] ?? "";
    if (!expected.startsWith(":")) {
      if (expected !== given) return null;
      continue;
    }
    let value: string;
    try {
      value = decodeURIComponent(given);
    } catch {
      return null;
    }
    if (!PARAM.test(value)) return null;
    params[expected.slice(1)] = value;
  }
  return params;
}

/** A pattern with its named parts filled in, each one encoded. */
export function pathTo(pattern: string, params: Params = {}): string {
  return pattern.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(params[name] ?? ""));
}

const samePageListeners = new Set<() => void>();

/**
 * Calls back when a link to the page already shown is clicked: nothing moves, so the page
 * reads its data again instead. Returns how to stop.
 */
export function onSamePage(listener: () => void): () => void {
  samePageListeners.add(listener);
  return () => {
    samePageListeners.delete(listener);
  };
}

export interface NavigateOptions {
  /**
   * The page takes the place of the one shown, as a tab does, and does not come after it: Back
   * then leaves both, for where the first was opened from.
   */
  replace?: boolean;
}

export function navigate(path: string, { replace = false }: NavigateOptions = {}): void {
  const here = currentPath();
  const same = path === here || path === `${here}${window.location.search}`;
  if (!same) {
    if (replace) window.history.replaceState(window.history.state, "", path);
    else window.history.pushState({ from: `${here}${window.location.search}` }, "", path);
  }
  window.scrollTo(0, 0);
  for (const listener of [...listeners]) listener();
  if (same) for (const listener of [...samePageListeners]) listener();
}

/**
 * The page of the app this one was opened from, as a path; null when it was opened from none:
 * by its address, in a new tab, from an alert, after a sign-in.
 */
export function cameFrom(): string | null {
  const state: unknown = window.history.state;
  const from = typeof state === "object" && state !== null ? (state as { from?: unknown }).from : null;
  // Only a path of this app: the state is the browser's to keep, and outlives a deploy.
  return typeof from === "string" && /^\/(?!\/)/.test(from) ? from : null;
}

/**
 * Goes back to where the page was opened from: the browser's own Back, which also puts that
 * page where it was scrolled to. A page opened from none goes to `fallback` instead.
 */
export function goBack(fallback: string): void {
  if (cameFrom() !== null) window.history.back();
  else navigate(fallback);
}

/** A click that is the app's to take: one with a modifier key is the browser's, for a new tab or window. */
export function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  return !event.defaultPrevented && event.button === 0 && !modified;
}

/** What an `<a>` needs to change the page without loading the app again. */
export function routeTo(
  path: string,
  options: NavigateOptions = {},
): {
  href: string;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
} {
  return {
    href: path,
    onClick(event) {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      navigate(path, options);
    },
  };
}

export function Link({
  href,
  replace,
  children,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string } & NavigateOptions) {
  return (
    <a {...rest} {...routeTo(href, { replace })}>
      {children}
    </a>
  );
}
