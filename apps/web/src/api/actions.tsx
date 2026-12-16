import { useSyncExternalStore } from "react";
import type { Tone } from "../lib/labels";
import { ResourceCache, useResourceCache } from "./resource";

/**
 * What a person's action waits for, kept with the answers so that every screen can show it.
 *
 * Every action has the regions on screen read again the moment the server answers it (the
 * cache hears of each one: see api/resource.tsx). Some actions change something that lands a
 * little later, outside the request: Start run sets off a run, a merge has Linear close the
 * ticket, Stop run ends a worker. For those the screen starts a wait. Until the change shows:
 *
 * - what was acted on reads as the wait's `label` ("Starting", "Stopping", "Merged"), in the
 *   place of its old state, on whatever screen shows it, and its region's age line says
 *   Updating;
 * - everything on screen is read again at once, twice more two seconds apart, then every five;
 * - the wait's own read tells whether the change has landed. Then the wait is over, and the
 *   screens show what they read: everything else on screen is read once more at that moment,
 *   and again two seconds later, since one answer may be ahead of another.
 *
 * A change that has not shown after three minutes is `late`: the screens say so in the wait's
 * own words and offer the action again, and the wait goes on looking twice a minute, in case it
 * lands after all. A tab in the background looks at nothing, and looks at once when it is back.
 */
export interface WaitSpec<T> {
  /** What was acted on: a ticket's key. A new wait of the same kind takes the old one's place. */
  about: string;
  /** What is waited for: "run" (one starts), "stop" (one ends), "merge" (Linear closes the ticket). */
  kind: string;
  /** How the thing reads meanwhile: "Starting". */
  label: string;
  /** The colour of its dot. Left out: the agent's violet. */
  tone?: Tone;
  /** What is waited for, as a few words beside the label, where there is room: "Linear is closing the ticket". */
  note?: string;
  /** What is said once the change has not shown in time, as a sentence that does not name the thing. */
  lateWords: string;
  /** The read that tells whether the change has landed: its key, as the regions read it. */
  key: string;
  load: (signal: AbortSignal) => Promise<T>;
  landed: (answer: T) => boolean;
  /** How long before it is late, in ms. Left out: WAIT_FOR_MS. */
  forMs?: number;
}

/** A wait under way, as the screens show it. */
export interface Wait {
  about: string;
  kind: string;
  label: string;
  tone: Tone;
  note: string | null;
  /** When the action was taken, in ms. */
  since: number;
  /** The change has not shown in time. */
  late: boolean;
  lateWords: string;
}

/** The pauses before the first looks after the one made at once, then how often. */
export const WAIT_FIRST_MS = [2_000, 2_000] as const;
export const WAIT_EVERY_MS = 5_000;
/** How long a change may take before the screens say it has not shown. */
export const WAIT_FOR_MS = 3 * 60_000;
/** How often a late wait still looks. */
export const WAIT_LATE_EVERY_MS = 30_000;
/** How long after a change showed everything on screen is read once more. */
export const WAIT_SETTLE_MS = 2_000;

export interface Actions {
  /** Starts a wait: see WaitSpec. */
  wait<T>(spec: WaitSpec<T>): void;
  /** Ends a wait, as when its late notice is dismissed. */
  end(about: string, kind: string): void;
}

interface Going {
  spec: WaitSpec<unknown>;
  since: number;
  late: boolean;
  /** How many looks were made. */
  looks: number;
  timer: number | undefined;
  unsubscribe: () => void;
}

const idOf = (about: string, kind: string) => `${kind} ${about}`;

class Waits implements Actions {
  private readonly going = new Map<string, Going>();
  private readonly listeners = new Set<() => void>();
  private list: readonly Wait[] = [];
  private watching = false;
  /** The read made a moment after a change showed. */
  private settling: number | undefined;

  constructor(private readonly cache: ResourceCache) {
    cache.onClose(() => {
      for (const id of [...this.going.keys()]) this.drop(id);
      window.clearTimeout(this.settling);
      this.publish();
    });
  }

  snapshot = (): readonly Wait[] => this.list;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  wait = <T,>(spec: WaitSpec<T>): void => {
    const id = idOf(spec.about, spec.kind);
    this.drop(id);
    const going: Going = {
      spec: spec as WaitSpec<unknown>,
      since: Date.now(),
      late: false,
      looks: 0,
      timer: undefined,
      // Any answer for the key is looked at, whoever asked for it.
      unsubscribe: this.cache.subscribe(spec.key, (what) => {
        if (what === "answer") this.judge(id);
      }),
    };
    this.going.set(id, going);
    this.publish();
    this.look(id);
  };

  end = (about: string, kind: string): void => {
    this.drop(idOf(about, kind));
    this.publish();
  };

  /** Has everything on screen read again, and asks what tells whether the change has landed. */
  private look(id: string): void {
    const going = this.going.get(id);
    if (going === undefined) return;
    window.clearTimeout(going.timer);
    const { key, load, forMs = WAIT_FOR_MS } = going.spec;
    if (document.visibilityState === "visible") {
      // A screen that is only now shown is reading already, since whatever changed last: that
      // read tells. Otherwise what is on screen is from before, and is read again.
      if (going.looks > 0 || !this.cache.asking(key)) this.cache.changed();
      // What fails now is asked again at the next look.
      this.cache.load(key, load).catch(() => {});
    }
    let pause = going.late ? WAIT_LATE_EVERY_MS : (WAIT_FIRST_MS[going.looks] ?? WAIT_EVERY_MS);
    // The last look in time is made when the time is up: its answer says whether it is late.
    const left = going.since + forMs - Date.now();
    if (!going.late && left > 0) pause = Math.min(pause, left);
    going.looks += 1;
    going.timer = window.setTimeout(() => this.look(id), pause);
  }

  private judge(id: string): void {
    const going = this.going.get(id);
    const kept = going === undefined ? undefined : this.cache.get(going.spec.key);
    if (going === undefined || kept === undefined) return;
    let landed = false;
    try {
      landed = going.spec.landed(kept.data);
    } catch {
      // An answer of another outline says nothing either way.
    }
    if (landed) {
      const { key } = going.spec;
      this.drop(id);
      this.publish();
      // The change is in. What else shows it is read now, once this answer is dealt with: the
      // answer that told is from after the change, and stands. And everything once more in a
      // moment, since one answer may be ahead of another.
      queueMicrotask(() => this.cache.changed(key));
      window.clearTimeout(this.settling);
      this.settling = window.setTimeout(() => {
        if (document.visibilityState === "visible") this.cache.changed();
      }, WAIT_SETTLE_MS);
      return;
    }
    // Late only by an answer that says so: a tab back from the background looks first.
    if (!going.late && Date.now() - going.since >= (going.spec.forMs ?? WAIT_FOR_MS)) {
      going.late = true;
      window.clearTimeout(going.timer);
      going.timer = window.setTimeout(() => this.look(id), WAIT_LATE_EVERY_MS);
      this.publish();
    }
  }

  private drop(id: string): void {
    const going = this.going.get(id);
    if (going === undefined) return;
    window.clearTimeout(going.timer);
    going.unsubscribe();
    this.going.delete(id);
  }

  private readonly lookedAt = (): void => {
    if (document.visibilityState !== "visible") return;
    for (const id of [...this.going.keys()]) this.look(id);
  };

  private publish(): void {
    this.list = [...this.going.values()].map(({ spec, since, late }) => ({
      about: spec.about,
      kind: spec.kind,
      label: spec.label,
      tone: spec.tone ?? "primary",
      note: spec.note ?? null,
      since,
      late,
      lateWords: spec.lateWords,
    }));
    const watch = this.going.size > 0;
    if (watch !== this.watching) {
      this.watching = watch;
      if (watch) document.addEventListener("visibilitychange", this.lookedAt);
      else document.removeEventListener("visibilitychange", this.lookedAt);
    }
    for (const listener of [...this.listeners]) listener();
  }
}

const waitsBy = new WeakMap<ResourceCache, Waits>();

function waitsOf(cache: ResourceCache): Waits {
  let waits = waitsBy.get(cache);
  if (waits === undefined) {
    waits = new Waits(cache);
    waitsBy.set(cache, waits);
  }
  return waits;
}

const NO_ACTIONS: Actions = { wait: () => {}, end: () => {} };

/**
 * Starting and ending waits. Outside the signed-in app, as where one part is drawn by itself,
 * there is no cache to keep them in and no screen to show them: nothing waits.
 */
export function useActions(): Actions {
  const cache = useResourceCache();
  return cache === null ? NO_ACTIONS : waitsOf(cache);
}

const NONE: readonly Wait[] = [];
const none = () => NONE;
const never = () => () => {};

/** Every wait under way, on whatever screen it was started. */
export function useWaits(): readonly Wait[] {
  const cache = useResourceCache();
  const waits = cache === null ? null : waitsOf(cache);
  return useSyncExternalStore(waits?.subscribe ?? never, waits?.snapshot ?? none);
}

/** The wait on one thing, of one kind or of any: null when there is none, or nothing is named. */
export function useWait(about: string | null, kind?: string): Wait | null {
  const waits = useWaits();
  if (about === null) return null;
  return waits.find((wait) => wait.about === about && (kind === undefined || wait.kind === kind)) ?? null;
}

/**
 * Whether a region is being read again and again for a change that has not shown yet: its age
 * line says so. `about` narrows it to one thing's waits; left out, any wait counts.
 */
export function useUpdating(about?: string): boolean {
  return useWaits().some((wait) => !wait.late && (about === undefined || wait.about === about));
}
