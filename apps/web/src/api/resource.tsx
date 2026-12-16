import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { onSamePage } from "../lib/router";
import { ApiError, SignedOutError, onActed } from "./client";

/**
 * A region's data, read live with a short cache. Every region reads through this, so that each
 * one says how old its data is and keeps its last answer when a newer one cannot be had.
 *
 * - A region asks when it is shown, again every `refreshMs` while the tab is looked at, when the
 *   tab is looked at again, and on `reload`. A tab in the background asks nothing.
 * - Answers are kept per key for as long as the person is signed in. A region shown again draws
 *   its last answer at once and asks again: what is kept is never left standing. Only an answer
 *   a moment old is not asked for again, or one younger than the `freshMs` its region gives.
 * - Every region that reads one key shows the same answer: one that comes for any of them shows
 *   in all of them, and two that ask at the same moment share one request.
 * - What may have changed the data says so. `changed()`: something was done, as after every
 *   action a person takes (the client says when) and after a click on the link of the page
 *   already shown. `markOld()`: these keys changed. The regions on screen that refresh by
 *   themselves ask again at once, and the others when they are next shown.
 * - A failure leaves the last answer on screen, with the failure beside it. It is tried again
 *   by itself a few times, with longer pauses, unless the server refused: waiting changes no
 *   refusal.
 */

export interface Resource<T> {
  /** The last answer. It stays while a newer one is fetched, and when that fails. */
  data: T | null;
  /** When `data` arrived, in ms. Null: no answer yet. */
  at: number | null;
  /** A request is under way. */
  loading: boolean;
  /** Why the last request failed, in words for the person at the screen. Null when it did not. */
  error: string | null;
  /** Asks again now. */
  reload: () => void;
}

export interface ResourceOptions {
  /**
   * Asks again this often while the page is looked at, in ms. 0: only when shown. A region that
   * refreshes by itself also asks again when something changed, and when the tab is looked at
   * again.
   */
  refreshMs?: number;
  /**
   * A kept answer younger than this is shown without asking again, in ms, whatever has changed
   * since: for an answer that holds for a time of its own, or for good. Left out, an answer
   * holds for a moment (DEFAULT_FRESH_MS), and not past a change.
   */
  freshMs?: number;
}

export const DEFAULT_REFRESH_MS = 60_000;
/** Regions that are shown one after the other, in the same moment, share an answer. */
export const DEFAULT_FRESH_MS = 2_000;
/** How long after a read failed it is tried again by itself: each time later, then no more. */
export const RETRY_AFTER_MS = [2_000, 5_000, 15_000] as const;
/** How often the clock is checked against `refreshMs`. */
const CHECK_MS = 1_000;
/** A request that has not answered by then is given up, so it cannot hold up the next. */
const GIVE_UP_MS = 30_000;

interface Kept {
  data: unknown;
  at: number;
}

interface Entry extends Kept {
  /** The cache's count of changes when the answer was asked for: one asked before a change is old. */
  count: number;
  /** Its key was named as changed since it was asked for. */
  old: boolean;
}

/**
 * What a region is told about its key: an `answer` came, for it or for another region; the key
 * is `old`, so it asks again; something `changed`, so it asks again if it refreshes by itself.
 */
export type Told = "answer" | "old" | "changed";

/** Which keys: one, some, or those a test picks. */
export type KeyMatch = string | readonly string[] | ((key: string) => boolean);

/** The answers kept while a person is signed in, the requests under way, and who shows them. */
export class ResourceCache {
  private readonly kept = new Map<string, Entry>();
  private readonly flying = new Map<string, { flight: Promise<unknown>; count: number }>();
  private readonly told = new Map<string, Set<(what: Told) => void>>();
  /** Counts what changes: each `changed()` and each `markOld()`. */
  private count = 0;
  /** The count at the last `changed()`. */
  private changedAt = 0;
  /** The count when a key was last named old, for an answer that was on its way then. */
  private readonly named = new Map<string, number>();
  private readonly closers = new Set<() => void>();

  get(key: string): Kept | undefined {
    return this.kept.get(key);
  }

  /**
   * Puts an answer in, as a screen that has just changed something knows it: every region that
   * reads the key shows it. One of no time at all (`at` 0) is old, and is asked for again.
   */
  put(key: string, data: unknown, at: number = Date.now()): void {
    const old = at <= 0;
    this.kept.set(key, { data, at, count: this.count, old });
    this.tell(key, "answer");
    if (old) this.tell(key, "old");
  }

  /** Asks, unless the same key is being asked already: then the same answer serves both. */
  load<T>(key: string, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const already = this.flying.get(key);
    if (already) return already.flight as Promise<T>;
    const count = this.count;
    const flight = load(AbortSignal.timeout(GIVE_UP_MS)).then(
      (data) => {
        this.flying.delete(key);
        // Something changed while it was on its way: the answer may be from before that.
        const old = (this.named.get(key) ?? 0) > count;
        this.kept.set(key, { data, at: Date.now(), count, old });
        this.tell(key, "answer");
        if (old) this.tell(key, "old");
        else if (this.changedAt > count) this.tell(key, "changed");
        return data;
      },
      (cause: unknown) => {
        this.flying.delete(key);
        throw cause;
      },
    );
    this.flying.set(key, { flight, count });
    return flight;
  }

  /** Whether the key is being asked for now, by a request made since the last change. */
  asking(key: string): boolean {
    const flying = this.flying.get(key);
    return flying !== undefined && flying.count >= this.changedAt && (this.named.get(key) ?? 0) <= flying.count;
  }

  /** Whether what is kept may be shown without asking again (see `freshMs`). */
  isGood(key: string, freshMs?: number): boolean {
    const kept = this.kept.get(key);
    if (kept === undefined || kept.old) return false;
    const age = Date.now() - kept.at;
    return freshMs === undefined ? age < DEFAULT_FRESH_MS && kept.count >= this.changedAt : age < freshMs;
  }

  /** These keys changed: the regions that show them ask again now, the others when next shown. */
  markOld(match: KeyMatch): void {
    const fits =
      typeof match === "function"
        ? match
        : typeof match === "string"
          ? (key: string) => key === match
          : (key: string) => match.includes(key);
    this.count += 1;
    for (const key of new Set([...this.kept.keys(), ...this.flying.keys(), ...this.told.keys()])) {
      if (!fits(key)) continue;
      this.named.set(key, this.count);
      const kept = this.kept.get(key);
      if (kept) kept.old = true;
      this.tell(key, "old");
    }
  }

  /**
   * Something changed, and which answers it touches is not known: the regions on screen that
   * refresh by themselves ask again now, and every other answer is asked for again when shown.
   * `but` names the one answer that is known to be from after the change: it stands.
   */
  changed(but?: string): void {
    this.count += 1;
    this.changedAt = this.count;
    const spared = but === undefined ? undefined : this.kept.get(but);
    if (spared) spared.count = this.count;
    for (const key of [...this.told.keys()]) if (key !== but) this.tell(key, "changed");
  }

  /** Tells a region about its key. Returns how to stop. */
  subscribe(key: string, listener: (what: Told) => void): () => void {
    const listeners = this.told.get(key) ?? new Set();
    this.told.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.told.get(key) === listeners) this.told.delete(key);
    };
  }

  /** Calls back when the cache is dropped, as on signing out: what runs beside it stops. */
  onClose(closer: () => void): () => void {
    this.closers.add(closer);
    return () => {
      this.closers.delete(closer);
    };
  }

  close(): void {
    for (const closer of [...this.closers]) closer();
  }

  private tell(key: string, what: Told): void {
    for (const listener of [...(this.told.get(key) ?? [])]) listener(what);
  }
}

const CacheContext = createContext<ResourceCache | null>(null);

/**
 * Keeps answers for the regions inside it. The signed-in app has one; signing out drops it.
 * It hears of every action the person takes, and of a click on the link of the page already
 * shown: both have the regions on screen read again.
 */
export function ResourceProvider({ children }: { children: ReactNode }) {
  const [cache] = useState(() => new ResourceCache());
  useEffect(() => {
    const stops = [onActed(() => cache.changed()), onSamePage(() => cache.changed())];
    return () => {
      for (const stop of stops) stop();
      cache.close();
    };
  }, [cache]);
  return <CacheContext.Provider value={cache}>{children}</CacheContext.Provider>;
}

/** The cache of the signed-in app, for a screen that wants to put in what it has just changed. */
export function useResourceCache(): ResourceCache | null {
  return useContext(CacheContext);
}

/** In words for the person at the screen. */
export function failureWords(cause: unknown): string {
  return cause instanceof ApiError ? cause.message : "The request did not finish.";
}

/** What the client says a service answered, when the server's 502 names it: "(403)." at the end. */
const SERVICE_ANSWERED = /\((\d{3})\)\.?$/;

/**
 * Whether asking again later could go better. Not after a refusal: the server's own (a 4xx),
 * or that of the service it asked, which a 502 passes on in the client's words, with the
 * status the service gave at their end ("refused the request (403)."). A request that did not
 * finish, a server that could not be reached and one that failed may all do better in a
 * moment, and so may one that was told to wait.
 */
export function mayPassLater(cause: unknown): boolean {
  if (!(cause instanceof ApiError) || cause.status === null) return true;
  const said = cause.status === 502 ? SERVICE_ANSWERED.exec(cause.message)?.[1] : undefined;
  const status = said === undefined ? cause.status : Number(said);
  return status < 400 || status >= 500 || status === 408 || status === 429;
}

interface State<T> {
  key: string | null;
  data: T | null;
  at: number | null;
  loading: boolean;
  error: string | null;
}

function stateFor<T>(cache: ResourceCache, key: string | null, freshMs: number | undefined): State<T> {
  const kept = key === null ? undefined : cache.get(key);
  return {
    key,
    data: kept === undefined ? null : (kept.data as T),
    at: kept?.at ?? null,
    loading: key !== null && !cache.isGood(key, freshMs),
    error: null,
  };
}

/**
 * Reads `key` with `load`. The key names the data: two regions with one key share it, so give
 * the address with its query, such as "/api/development/pulls?repo=web". Null reads nothing.
 */
export function useResource<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
  { refreshMs = DEFAULT_REFRESH_MS, freshMs }: ResourceOptions = {},
): Resource<T> {
  const shared = useContext(CacheContext);
  const [own] = useState(() => new ResourceCache());
  const cache = shared ?? own;

  const [state, setState] = useState<State<T>>(() => stateFor(cache, key, freshMs));
  // Another key is another resource: what is shown is what is kept for it, if anything.
  let shown = state;
  if (state.key !== key) {
    shown = stateFor(cache, key, freshMs);
    setState(shown);
  }

  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });

  const [attempt, setAttempt] = useState(0);
  // Set by reload, by the clock and by what changed: ask even when what is kept is fresh.
  const forced = useRef(false);
  const askedAt = useRef(0);
  // The last read failed; how often it was tried again by itself; the next try, and whether
  // a read came due while the tab was in the background.
  const failed = useRef(false);
  const tries = useRef(0);
  const retry = useRef<number | undefined>(undefined);
  const held = useRef(false);

  const ask = useCallback(() => {
    forced.current = true;
    setAttempt((count) => count + 1);
  }, []);

  useEffect(() => {
    // Another key starts with a clean slate.
    failed.current = false;
    tries.current = 0;
    held.current = false;
  }, [key, cache]);

  useEffect(() => {
    if (key === null) return;
    const kept = cache.get(key);
    if (!forced.current && kept !== undefined && cache.isGood(key, freshMs)) {
      askedAt.current = kept.at;
      return;
    }
    forced.current = false;
    held.current = false;
    let live = true;
    askedAt.current = Date.now();
    setState((now) => (now.key === key && !now.loading ? { ...now, loading: true } : now));
    cache.load(key, (signal) => loader.current(signal)).then(
      (data) => {
        if (!live) return;
        failed.current = false;
        tries.current = 0;
        setState({ key, data, at: cache.get(key)?.at ?? Date.now(), loading: false, error: null });
      },
      (cause: unknown) => {
        // A call that ended the session has nothing to say here: the sign-in screen is shown.
        if (!live || cause instanceof SignedOutError) return;
        failed.current = true;
        setState((now) => (now.key === key ? { ...now, loading: false, error: failureWords(cause) } : now));
        const pause = RETRY_AFTER_MS[tries.current];
        if (pause === undefined || !mayPassLater(cause)) return;
        tries.current += 1;
        retry.current = window.setTimeout(() => {
          // A tab in the background asks nothing: the try waits until it is looked at.
          if (document.visibilityState === "visible") ask();
          else held.current = true;
        }, pause);
      },
    );
    return () => {
      live = false;
      window.clearTimeout(retry.current);
    };
  }, [key, attempt, cache, freshMs, ask]);

  useEffect(() => {
    if (key === null) return;
    // A tab in the background asks nothing: what it is told waits until it is looked at.
    const askWhenSeen = () => {
      if (document.visibilityState === "visible") ask();
      else held.current = true;
    };
    return cache.subscribe(key, (what) => {
      if (what === "old") return askWhenSeen();
      if (what === "changed") {
        if (refreshMs > 0 && !cache.isGood(key, freshMs)) askWhenSeen();
        return;
      }
      // An answer came, whoever asked: every region that reads the key shows it.
      const kept = cache.get(key);
      if (kept === undefined) return;
      failed.current = false;
      tries.current = 0;
      window.clearTimeout(retry.current);
      setState((now) =>
        now.key !== key || (now.data === kept.data && now.at === kept.at && !now.loading && now.error === null)
          ? now
          : { key, data: kept.data as T, at: kept.at, loading: false, error: null },
      );
    });
  }, [key, cache, refreshMs, freshMs, ask]);

  useEffect(() => {
    if (key === null) return;
    const lookedAt = () => {
      if (document.visibilityState !== "visible") return;
      // A read that came due in the background is made now. And what refreshes by itself is
      // read again, as when its screen is shown.
      if (held.current || (refreshMs > 0 && (failed.current || !cache.isGood(key, freshMs)))) ask();
    };
    document.addEventListener("visibilitychange", lookedAt);
    if (refreshMs <= 0) return () => document.removeEventListener("visibilitychange", lookedAt);
    const every = Math.min(CHECK_MS, refreshMs);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      // Half a check early rather than a whole one late.
      if (Date.now() - askedAt.current < refreshMs - every / 2) return;
      ask();
    }, every);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", lookedAt);
    };
  }, [key, cache, refreshMs, freshMs, ask]);

  const reload = useCallback(() => {
    // A person's press gets its own tries.
    tries.current = 0;
    forced.current = true;
    setState((now) => (now.key === null ? now : { ...now, loading: true, error: null }));
    setAttempt((count) => count + 1);
  }, []);

  return { data: shown.data, at: shown.at, loading: shown.loading, error: shown.error, reload };
}
