import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECURITY_SAID, signSession, type SessionClaims } from "@autopilot/core";
import {
  DATA_SOURCES,
  SECURITY_KEYS,
  emptyRepoSummary,
  readKeptSettings,
  readSummaryDoc,
  type KeptScan,
  type SeenRepository,
} from "@autopilot/core/security";
import type { Deps } from "../src/ports";
import { SCANS_PER_TICK, readScheduleDoc, scheduleStep } from "../src/web/security/schedule";
import { GATHERING_STOPPING } from "../src/web/security/scans";
import { sourceNotes } from "../src/web/security/settings";
import { BASE, NOW, RUN_KEY, http, httpEvent, noted, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The schedule with Settings: what a person saves, and the scans and the gathering the tick
 * starts by itself. Starting a scan is the control function's side (scans.ts): here it is a
 * stand-in that claims the scan in the summary, as the real one does, and says what it was asked.
 */
const scans = vi.hoisted(() => ({
  asked: [] as { repo: string; trigger: string; by: string | null; baseUrl: string }[],
  gatherings: [] as { by: string | null; baseUrl: string }[],
  refuse: {} as Record<string, "scanning" | "slotsFull" | "nothingToScan" | "lostStopping">,
  throwFor: {} as Record<string, boolean>,
  gatherRefused: null as string | null,
  saved: null as Map<string, unknown> | null,
  now: 0,
}));

vi.mock("../src/web/security/scans", async (original) => ({
  ...(await original<typeof import("../src/web/security/scans")>()),
  launchScan: async (_deps: unknown, ask: { repository: SeenRepository; trigger: string; by: string | null; baseUrl: string }) => {
    const name = ask.repository.fullName;
    if (scans.throwFor[name]) throw new Error("ECS could not be asked");
    const reason = scans.refuse[name];
    // Refused as the real one refuses: the contract's sentence, and its key as the reason.
    if (reason) return { refused: SECURITY_SAID[reason], reason };
    scans.asked.push({ repo: name, trigger: ask.trigger, by: ask.by, baseUrl: ask.baseUrl });
    const scan: KeptScan = {
      runId: `run-${scans.asked.length}`,
      trigger: ask.trigger as KeptScan["trigger"],
      by: ask.by,
      commit: "1".repeat(40),
      startedAt: new Date(scans.now).toISOString(),
      endedAt: null,
      ok: null,
      detail: null,
      looked: [],
      data: null,
    };
    // The claim, as scans.ts makes it in the summary.
    const saved = scans.saved!;
    const summary = readSummaryDoc(saved.get(SECURITY_KEYS.summary));
    const id = String(ask.repository.id);
    summary.repositories[id] = { ...(summary.repositories[id] ?? emptyRepoSummary(name)), going: scan };
    saved.set(SECURITY_KEYS.summary, summary);
    return { started: scan };
  },
  launchAdvisories: async (_deps: unknown, ask: { by: string | null; baseUrl: string }) => {
    if (scans.gatherRefused) return { refused: scans.gatherRefused };
    scans.gatherings.push(ask);
    scans.saved!.set(SECURITY_KEYS.gathering, {
      v: 1,
      going: { runId: "gather-1", by: null, startedAt: new Date(scans.now).toISOString(), endedAt: null, ok: null, summary: null },
      last: null,
    });
    return { started: "gather-1" };
  },
}));

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: null, pushedAt: null };
};

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body ? { "content-type": "application/json" } : {}),
  });
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, any>;

/** Fresh vulnerability data at `when`, so the tick does not gather it first. It speaks of every source, as a gathering does. */
const freshData = (saved: Map<string, unknown>, when: number, sources: readonly string[] = DATA_SOURCES) =>
  saved.set(SECURITY_KEYS.data, {
    v: 1,
    version: "20270101T000000Z",
    builtAt: iso(when),
    runId: "0123456789ab",
    sources: sources.map((name) => ({ name, ok: true, at: iso(when), records: 1, note: "" })),
    pieces: [],
  });

/** The function at a moment of the test's choosing, with a bucket and a GitHub App that sees `repositories`. */
function world(repositories: SeenRepository[], start: string, options: { base?: string | null; data?: boolean; scanned?: boolean } = {}) {
  const made = setup({ web: WEB_ON });
  const objects = securityObjects();
  // Unless a test is about a first scan, each repository was scanned by a person long before.
  if (options.scanned !== false) {
    const summary = readSummaryDoc(null);
    for (const repository of repositories) {
      summary.repositories[String(repository.id)] = {
        ...emptyRepoSummary(repository.fullName),
        lastScan: { runId: "person-0", trigger: "person", by: "octo-cat", commit: "0".repeat(40), startedAt: "2026-12-01T00:00:00.000Z", endedAt: "2026-12-01T00:10:00.000Z", ok: true, detail: null, looked: [], data: null },
      };
    }
    objects.saved.set(SECURITY_KEYS.summary, summary);
  }
  let list = repositories;
  made.deps.ui.security = securityPortWith(objects, [], {
    repositories: async () => ({ repositories: structuredClone(list), more: false }),
  });
  let now = at(start);
  scans.now = now;
  scans.saved = objects.saved;
  made.deps.now = () => now;
  if (options.base !== null) made.deps.webMemory.callbackBase = options.base ?? BASE;
  const setNow = (when: string | number) => {
    now = typeof when === "number" ? when : at(when);
    scans.now = now;
    // The data is gathered each day: keep it fresh unless a test is about that.
    if (options.data !== false) freshData(objects.saved, now);
  };
  setNow(now);
  const tick = async (when?: string | number) => {
    if (when !== undefined) setNow(when);
    return await scheduleStep(made.deps);
  };
  /** The scans the stand-in started, by repository, and forgets them. */
  const started = () => scans.asked.splice(0).map((one) => one.repo);
  /** Every scan going is over now, as a worker's report would say. */
  const finish = () => {
    const summary = readSummaryDoc(objects.saved.get(SECURITY_KEYS.summary));
    for (const entry of Object.values(summary.repositories)) {
      if (entry.going) entry.lastScan = { ...entry.going, endedAt: iso(now), ok: true };
      entry.going = null;
    }
    objects.saved.set(SECURITY_KEYS.summary, summary);
  };
  const settings = (value: unknown) => objects.saved.set(SECURITY_KEYS.settings, value);
  const setRepositories = (next: SeenRepository[]) => {
    list = next;
    objects.saved.delete(SECURITY_KEYS.repositories);
  };
  return { ...made, objects, saved: objects.saved, tick, started, finish, settings, setNow, setRepositories };
}

const daily = (hour: number) => ({ schedule: { every: "day", hour, weekday: 1 }, onPull: false });
const weekly = (weekday: number, hour: number) => ({ schedule: { every: "week", hour, weekday }, onPull: false });
const kept = (when: unknown, change: Record<string, unknown> = {}) => ({
  v: 1,
  when,
  each: [],
  autoTicket: { on: false },
  sources: {},
  changedBy: "octo-cat",
  changedAt: "2026-12-01T00:00:00.000Z",
  ...change,
});

const SHOP = seen(4711, "acme/shop");
const DOCS = seen(12, "acme/docs");

beforeEach(() => {
  scans.asked.length = 0;
  scans.gatherings.length = 0;
  scans.refuse = {};
  scans.throwFor = {};
  scans.gatherRefused = null;
});

describe("the schedule, on the tick", () => {
  it("scans every repository each day at 06:00 UTC while nobody has saved anything", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-04T05:59:00Z");
    expect(w.started()).toEqual([]);
    expect(await w.tick("2027-01-04T06:00:00Z")).toContain("started the scheduled scan of acme/docs, acme/shop");
    expect(w.started()).toEqual(["acme/docs", "acme/shop"]);
    await w.tick("2027-01-04T06:01:00Z");
    expect(w.started()).toEqual([]);
  });

  it("starts the scan with the schedule's trigger, nobody's name and the function's address", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    await w.tick();
    await w.tick("2027-01-04T06:00:00Z");
    expect(scans.asked).toEqual([{ repo: "acme/shop", trigger: "schedule", by: null, baseUrl: BASE }]);
  });

  it("falls due at midnight UTC, and once a day across the turn of the day", async () => {
    const w = world([SHOP], "2027-01-01T23:59:00Z");
    w.settings(kept(daily(0)));
    await w.tick();
    await w.tick("2027-01-01T23:59:59Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-02T00:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-02T00:40:00Z");
    await w.tick("2027-01-02T23:59:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-03T00:00:30Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("scans weekly on its UTC weekday, across the turn of the week", async () => {
    // 2027-01-02 is a Saturday, 2027-01-03 a Sunday (weekday 0).
    const w = world([SHOP], "2027-01-02T12:00:00Z");
    w.settings(kept(weekly(0, 23)));
    await w.tick();
    await w.tick("2027-01-03T22:59:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-03T23:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    for (const day of ["2027-01-04T00:00:00Z", "2027-01-06T23:00:00Z", "2027-01-10T22:59:00Z"]) await w.tick(day);
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-10T23:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("makes up missed hours once, not once for every hour missed", async () => {
    const w = world([SHOP], "2027-01-01T05:00:00Z");
    await w.tick();
    // No tick for three days.
    await w.tick("2027-01-04T12:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-04T12:01:00Z");
    await w.tick("2027-01-05T05:59:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("goes by a repository's own schedule, and never scans one set to only when asked", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T01:00:00Z");
    w.settings(
      kept(daily(6), {
        each: [
          { repoId: SHOP.id, repo: SHOP.fullName, ...daily(3) },
          { repoId: DOCS.id, repo: DOCS.fullName, schedule: { every: "off", hour: 6, weekday: 1 }, onPull: true },
        ],
      }),
    );
    await w.tick();
    await w.tick("2027-01-04T03:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    for (const when of ["2027-01-04T06:00:00Z", "2027-01-05T00:00:00Z", "2027-01-09T06:00:00Z"]) await w.tick(when);
    expect(w.started().filter((repo) => repo === "acme/docs")).toEqual([]);
  });

  it("scans a repository that was never scanned at once, then goes by its schedule", async () => {
    const w = world([SHOP], "2027-01-04T09:17:00Z", { scanned: false });
    expect(await w.tick()).toContain("started the scheduled scan of acme/shop");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-04T09:18:00Z");
    await w.tick("2027-01-05T05:59:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("scans many new repositories at once over the following minutes, the data gathered first", async () => {
    const many = Array.from({ length: 7 }, (_, i) => seen(100 + i, `acme/service-${i}`));
    const w = world(many, "2027-01-04T09:00:00Z", { scanned: false, data: false });
    await w.tick();
    expect(scans.gatherings).toHaveLength(1);
    expect(w.started()).toEqual([]);
    freshData(w.saved, at("2027-01-04T09:20:00Z"));
    w.saved.set(SECURITY_KEYS.gathering, { v: 1, going: null, last: { runId: "gather-1", by: null, startedAt: "2027-01-04T09:00:00Z", endedAt: "2027-01-04T09:20:00Z", ok: true, summary: "ok" } });
    const counts: number[] = [];
    for (const minute of ["21", "22", "23", "24"]) {
      await w.tick(`2027-01-04T09:${minute}:00Z`);
      counts.push(w.started().length);
    }
    expect(counts).toEqual([3, 3, 1, 0]);
  });

  it("does not scan a new repository set to only when asked", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T09:00:00Z", { scanned: false });
    w.settings(kept(daily(6), { each: [{ repoId: DOCS.id, repo: DOCS.fullName, schedule: { every: "off", hour: 6, weekday: 1 }, onPull: true }] }));
    await w.tick();
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("starts no first scan while paused, and makes it up once when Autopilot goes on", async () => {
    const w = world([SHOP], "2027-01-04T09:00:00Z", { scanned: false });
    w.config.saved.pause = { paused: true, by: "octo-cat", at: "2027-01-04T08:00:00Z" };
    await w.tick();
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual([]);
    w.config.saved.pause = { paused: false, by: "octo-cat", at: "2027-01-05T10:00:00Z" };
    await w.tick("2027-01-05T10:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-05T10:01:00Z");
    expect(w.started()).toEqual([]);
  });

  it("starts nothing when no repository is scanned by itself, and asks GitHub nothing", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    w.settings(kept({ schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false }));
    let asked = 0;
    w.deps.ui.security.repositories = async () => (asked++, { repositories: [SHOP], more: false });
    await w.tick();
    await w.tick("2027-01-05T07:00:00Z");
    expect(w.started()).toEqual([]);
    expect(asked).toBe(0);
  });

  it("spreads many due at once over the following minutes, the longest due first", async () => {
    const many = Array.from({ length: 7 }, (_, i) => seen(100 + i, `acme/service-${i}`));
    const w = world(many, "2027-01-04T05:00:00Z");
    await w.tick();
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toHaveLength(SCANS_PER_TICK);
    expect(await w.tick("2027-01-04T06:01:00Z")).toContain("1 more due");
    expect(w.started()).toHaveLength(SCANS_PER_TICK);
    await w.tick("2027-01-04T06:02:00Z");
    expect(w.started()).toHaveLength(1);
    await w.tick("2027-01-04T06:03:00Z");
    expect(w.started()).toEqual([]);
  });

  it("waits for the hour after a schedule is saved, and a save holds from the next scan", async () => {
    const w = world([SHOP], "2027-01-04T04:00:00Z");
    w.settings(kept(daily(6)));
    await w.tick();
    // At 05:30 the hour is moved to 05:00: it has passed today, so it waits for tomorrow's.
    w.settings(kept(daily(5), { changedAt: "2027-01-04T05:30:00.000Z" }));
    await w.tick("2027-01-04T05:30:00Z");
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-05T05:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
  });

  it("waits for its hour with a repository scanned before it was first seen, and drops one the App no longer sees", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    // docs was scanned by a person (the world's summary says so), and the App shows it only later.
    const scannedBefore = readSummaryDoc(w.saved.get(SECURITY_KEYS.summary)).repositories[String(DOCS.id)];
    w.setRepositories([SHOP]);
    await w.tick();
    const summary = readSummaryDoc(w.saved.get(SECURITY_KEYS.summary));
    summary.repositories[String(DOCS.id)] = scannedBefore!;
    w.saved.set(SECURITY_KEYS.summary, summary);
    w.setRepositories([SHOP, DOCS]);
    await w.tick("2027-01-04T05:30:00Z");
    expect(w.started()).toEqual([]);
    await w.tick("2027-01-04T06:30:00Z");
    expect(w.started()).toEqual(["acme/docs", "acme/shop"]);
    w.setRepositories([SHOP]);
    await w.tick("2027-01-04T06:31:00Z");
    expect(Object.keys(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos)).toEqual([String(SHOP.id)]);
  });

  it("starts nothing twice, and skips nothing for good, when a tick fails half way", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    // The scan of docs is started; then the bucket will not take what the schedule notes.
    const objects = w.deps.ui.security.objects!;
    const put = objects.putJsonIf;
    objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.schedule) throw new Error("S3 is down");
      return await put(key, value, condition);
    };
    scans.throwFor["acme/shop"] = true;
    await expect(w.tick("2027-01-04T06:00:00Z")).rejects.toThrow("S3 is down");
    expect(w.started()).toEqual(["acme/docs"]);
    objects.putJsonIf = put;
    scans.throwFor = {};
    // The next minute: docs is not started again, shop is.
    await w.tick("2027-01-04T06:01:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    // Nor once the scan of docs is over.
    await w.tick("2027-01-04T07:00:00Z");
    expect(w.started()).toEqual([]);
  });

  it("tries a scan that failed to start again later, and lets the others go first meanwhile", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    scans.throwFor["acme/docs"] = true;
    await w.tick("2027-01-04T06:00:00Z");
    // docs is due first (by number) and failed: the tick starts nothing more.
    expect(w.started()).toEqual([]);
    expect(noted(w.deps).some((line) => line.includes("acme/docs: Error: ECS could not be asked"))).toBe(true);
    await w.tick("2027-01-04T06:00:30Z");
    expect(w.started()).toEqual(["acme/shop"]);
    delete scans.throwFor["acme/docs"];
    await w.tick("2027-01-04T06:02:00Z");
    expect(w.started()).toEqual(["acme/docs"]);
  });

  it("starts nothing more while every agent slot is in use, and holds no repository back for it", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    scans.refuse["acme/docs"] = "slotsFull";
    expect(await w.tick("2027-01-04T06:00:00Z")).toContain("every agent slot is in use");
    expect(w.started()).toEqual([]);
    expect(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos[String(DOCS.id)]?.tries ?? 0).toBe(0);
    // A slot frees up the next minute: docs goes first, as the longest due, with no wait.
    delete scans.refuse["acme/docs"];
    await w.tick("2027-01-04T06:00:30Z");
    expect(w.started()).toEqual(["acme/docs", "acme/shop"]);
  });

  it("waits with one note while lost scans' workers have not stopped, holds no repository back, and starts again by itself", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    // The door is shut for every repository: the first one asked ends the tick's starts.
    scans.refuse["acme/docs"] = "lostStopping";
    scans.refuse["acme/shop"] = "lostStopping";
    const said = await w.tick("2027-01-04T06:00:00Z");
    expect(said).toBe("earlier lost scans' workers have not stopped yet, so the scans that are due wait; 2 more due");
    expect(w.started()).toEqual([]);
    expect(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos[String(DOCS.id)]?.tries ?? 0).toBe(0);
    expect(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos[String(SHOP.id)]?.tries ?? 0).toBe(0);
    // The workers stop: the next minute both start, with nothing for a person to do.
    scans.refuse = {};
    await w.tick("2027-01-04T06:01:00Z");
    expect(w.started()).toEqual(["acme/docs", "acme/shop"]);
  });

  it("leaves a repository with nothing to scan until its next scheduled time, and goes on to the others", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    await w.tick();
    scans.refuse["acme/docs"] = "nothingToScan";
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    delete scans.refuse["acme/docs"];
    w.finish();
    // Not tried each minute, nor after an hour.
    for (const when of ["2027-01-04T06:01:00Z", "2027-01-04T06:05:00Z", "2027-01-04T07:30:00Z"]) await w.tick(when);
    expect(w.started()).toEqual([]);
    // The next day's 06:00 it is scanned with the others.
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual(["acme/docs", "acme/shop"]);
  });

  it("counts a scan going already as the one that is due", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    await w.tick();
    scans.refuse["acme/shop"] = "scanning";
    await w.tick("2027-01-04T06:00:00Z");
    delete scans.refuse["acme/shop"];
    expect(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos[String(SHOP.id)]?.tries).toBe(0);
    // It stood for the day's scan: none is started again that day.
    await w.tick("2027-01-04T06:01:00Z");
    expect(w.started()).toEqual([]);
  });

  it("starts nothing while Autopilot is paused, and makes up for it once when it goes on", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    await w.tick();
    w.config.saved.pause = { paused: true, by: "octo-cat", at: "2027-01-04T05:10:00Z" };
    await w.tick("2027-01-04T06:00:00Z");
    await w.tick("2027-01-05T06:00:00Z");
    expect(w.started()).toEqual([]);
    w.config.saved.pause = { paused: false, by: "octo-cat", at: "2027-01-05T09:00:00Z" };
    await w.tick("2027-01-05T09:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    w.finish();
    await w.tick("2027-01-05T09:01:00Z");
    expect(w.started()).toEqual([]);
  });

  it("starts nothing when the pause switch cannot be read", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    await w.tick();
    w.config.saved.pause = "garbled";
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toEqual([]);
    expect(noted(w.deps).some((line) => line.includes("pause switch could not be read"))).toBe(true);
  });

  it("gathers the data first when it is old, and scans wait while it is gathered", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z", { data: false });
    await w.tick();
    expect(scans.gatherings).toEqual([{ by: null, baseUrl: BASE }]);
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toEqual([]);
    // It is gathered: the scan that waited starts.
    freshData(w.saved, at("2027-01-04T06:10:00Z"));
    w.saved.set(SECURITY_KEYS.gathering, { v: 1, going: null, last: { runId: "gather-1", by: null, startedAt: "2027-01-04T05:00:00Z", endedAt: "2027-01-04T06:10:00Z", ok: true, summary: "ok" } });
    await w.tick("2027-01-04T06:11:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    expect(scans.gatherings).toHaveLength(1);
  });

  it("gathers fresh data again, once, when it was built before a source was added", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z", { data: false });
    // An hour old, and built by an Autopilot that knew nothing of Trivy's database.
    freshData(w.saved, at("2027-01-04T04:00:00Z"), DATA_SOURCES.filter((name) => name !== "trivy-db"));
    await w.tick();
    expect(scans.gatherings).toEqual([{ by: null, baseUrl: BASE }]);
    // The gathering records every source, gathered or not: nothing more is gathered while it is fresh.
    freshData(w.saved, at("2027-01-04T05:10:00Z"));
    w.saved.set(SECURITY_KEYS.gathering, { v: 1, going: null, last: { runId: "gather-1", by: null, startedAt: "2027-01-04T05:00:00Z", endedAt: "2027-01-04T05:10:00Z", ok: true, summary: "ok" } });
    await w.tick("2027-01-04T07:00:00Z");
    expect(scans.gatherings).toHaveLength(1);
  });

  it("scans with the data it has when a gathering will not start, and tries the gathering again an hour on", async () => {
    const w = world([SHOP], "2027-01-04T05:30:00Z", { data: false });
    scans.gatherRefused = "too many runs go at once";
    await w.tick();
    expect(noted(w.deps).some((line) => line.includes("could not be gathered: too many runs go at once"))).toBe(true);
    scans.gatherRefused = null;
    await w.tick("2027-01-04T06:00:00Z");
    expect(w.started()).toEqual(["acme/shop"]);
    expect(scans.gatherings).toEqual([]);
    await w.tick("2027-01-04T06:31:00Z");
    expect(scans.gatherings).toHaveLength(1);
  });

  it("tries a gathering that failed again an hour on, by itself: Security does not wait for the next day", async () => {
    const w = world([SHOP], "2027-01-04T02:00:00Z", { data: false });
    await w.tick();
    expect(scans.gatherings).toHaveLength(1);
    // Its worker failed and said so, as one did on a fresh install whose worker would not start it.
    w.saved.set(SECURITY_KEYS.gathering, { v: 1, going: null, last: { runId: "gather-1", by: null, startedAt: "2027-01-04T02:00:00.000Z", endedAt: "2027-01-04T02:01:00.000Z", ok: false, summary: "failed" } });
    await w.tick("2027-01-04T02:30:00Z");
    await w.tick("2027-01-04T02:59:00Z");
    expect(scans.gatherings).toHaveLength(1);
    await w.tick("2027-01-04T03:00:00Z");
    expect(scans.gatherings).toHaveLength(2);
  });

  it("tries the gathering again the next minute while a lost one's task is being stopped", async () => {
    const w = world([SHOP], "2027-01-04T05:30:00Z", { data: false });
    scans.gatherRefused = GATHERING_STOPPING;
    await w.tick();
    expect(scans.gatherings).toEqual([]);
    scans.gatherRefused = null;
    await w.tick("2027-01-04T05:31:00Z");
    expect(scans.gatherings).toHaveLength(1);
  });

  it("keeps the function's address for a copy that only ticks, and trusts only a function URL", async () => {
    const first = world([SHOP], "2027-01-04T05:00:00Z");
    await first.tick();
    expect(readScheduleDoc(first.saved.get(SECURITY_KEYS.schedule)).baseUrl).toBe(BASE);
    // Another copy, which has served no call: it calls back where the first was called.
    first.deps.webMemory.callbackBase = undefined;
    await first.tick("2027-01-04T06:00:00Z");
    expect(scans.asked.map((one) => one.baseUrl)).toEqual([BASE]);
    first.started();

    const second = world([SHOP], "2027-01-04T05:00:00Z", { base: null });
    second.saved.set(SECURITY_KEYS.schedule, { v: 1, baseUrl: "https://evil.example", gatherAt: null, repos: {} });
    await second.tick();
    await second.tick("2027-01-04T06:00:00Z");
    expect(second.started()).toEqual([]);
    expect(noted(second.deps).some((line) => line.includes("the function's address is not known yet"))).toBe(true);
  });
});

describe("Security's settings", () => {
  const save = (body: unknown) => asApp("PUT", "/api/security/settings", JSON.stringify(body));
  const request = (change: Record<string, unknown> = {}) => ({
    when: daily(6),
    each: [],
    autoTicket: { on: false },
    sources: [],
    ...change,
  });

  it("shows the defaults until anybody saves: every day at 06:00 UTC, and each pull request", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    const response = await http(asApp("GET", "/api/security/settings"), w.deps);
    expect(response.statusCode).toBe(200);
    const data = bodyOf(response);
    expect(data.when).toEqual({ schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true });
    expect(data.autoTicket).toEqual({ on: false });
    expect(data.repos).toEqual(["acme/shop", "acme/docs"]);
    expect(data.changedBy).toBeNull();
    expect(data.canSave).toBe(true);
    // Every source is on but GitHub's alerts, which a person turns on if they want them.
    expect(data.sources.filter((source: { on: boolean }) => !source.on).map((source: { key: string }) => source.key)).toEqual(["github-alerts"]);
  });

  it("saves the whole setting, with who saved it and when, and a repository's own and only-when-asked", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    const body = request({
      when: weekly(1, 3),
      each: [
        { repo: "ACME/Shop", ...daily(2) },
        { repo: "acme/docs", schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false },
      ],
      autoTicket: { on: true },
      sources: [{ key: "trivy", on: false }],
    });
    const response = await http(save(body), w.deps);
    expect(response.statusCode).toBe(200);
    const data = bodyOf(response);
    expect(data.changedBy).toBe("octo-cat");
    expect(data.changedAt).toBe("2027-01-04T05:00:00.000Z");
    expect(data.each).toEqual([
      { repo: "acme/shop", ...daily(2) },
      { repo: "acme/docs", schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false },
    ]);
    expect(data.sources.find((source: { key: string }) => source.key === "trivy").on).toBe(false);
    const stored = readKeptSettings(w.saved.get(SECURITY_KEYS.settings));
    expect(stored.each.map((one) => one.repoId)).toEqual([SHOP.id, DOCS.id]);
    expect(stored.autoTicket.on).toBe(true);
    expect(noted(w.deps)).toContain("PUT /api/security/settings | octo-cat saved Security's settings");
    // What GET shows is what was saved.
    expect(bodyOf(await http(asApp("GET", "/api/security/settings"), w.deps)).each).toEqual(data.each);
  });

  it("refuses what the contract's check refuses, and a repository the App cannot see, and keeps nothing", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    const wrong = await http(save({ when: { schedule: { every: "hourly", hour: 6, weekday: 1 }, onPull: true } }), w.deps);
    expect(wrong.statusCode).toBe(400);
    const twice = await http(save(request({ each: [{ repo: "acme/shop", ...daily(1) }, { repo: "ACME/shop", ...daily(2) }] })), w.deps);
    expect(bodyOf(twice).error).toBe("A repository is listed twice.");
    const unknown = await http(save(request({ each: [{ repo: "acme/elsewhere", ...daily(1) }] })), w.deps);
    expect(unknown.statusCode).toBe(404);
    expect(bodyOf(unknown)).toEqual({ error: SECURITY_SAID.noRepo });
    expect(w.saved.has(SECURITY_KEYS.settings)).toBe(false);
  });

  it("keeps a source turned off, and leaves alone a source a save does not name", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    await http(save(request({ sources: [{ key: "zizmor", on: false }] })), w.deps);
    await http(save(request({ sources: [{ key: "trivy", on: false }, { key: "not-a-source", on: false }] })), w.deps);
    expect(readKeptSettings(w.saved.get(SECURITY_KEYS.settings)).sources).toEqual({ zizmor: false, trivy: false });
    const data = bodyOf(await http(asApp("GET", "/api/security/settings"), w.deps));
    expect(data.sources.filter((source: { on: boolean }) => !source.on).map((source: { key: string }) => source.key).sort()).toEqual(["github-alerts", "trivy", "zizmor"]);
  });

  it("saves two at once only on the version each read: both land, and neither loses the other's source", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    const objects = w.deps.ui.security.objects!;
    const read = objects.getJsonTagged;
    // Both read before either writes.
    let reads = 0;
    let release!: () => void;
    const together = new Promise<void>((resolve) => (release = resolve));
    objects.getJsonTagged = async (key, options) => {
      const there = await read(key, options);
      if (key === SECURITY_KEYS.settings && ++reads <= 2) {
        if (reads === 2) release();
        await together;
      }
      return there;
    };
    const [one, two] = await Promise.all([
      http(save(request({ when: daily(1), sources: [{ key: "zizmor", on: false }] })), w.deps),
      http(save(request({ when: daily(2), sources: [{ key: "trivy", on: false }] })), w.deps),
    ]);
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    const stored = readKeptSettings(w.saved.get(SECURITY_KEYS.settings));
    expect(stored.sources).toEqual({ zizmor: false, trivy: false });
    expect(reads).toBeGreaterThan(2);
  });

  it("answers in the contract's words when there is no bucket", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z");
    w.deps.ui.security.objects = null;
    const response = await http(save(request()), w.deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: SECURITY_SAID.noBucket });
  });

  it("keeps the function's address when the settings are saved", async () => {
    const w = world([SHOP], "2027-01-04T05:00:00Z", { base: null });
    await http(save(request()), w.deps);
    expect(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).baseUrl).toBe(BASE);
  });

  it("says beside a source what stands in its way, naming the repository, and nothing without a note", async () => {
    const w = world([SHOP, DOCS], "2027-01-04T05:00:00Z");
    const without = bodyOf(await http(asApp("GET", "/api/security/settings"), w.deps));
    expect(without.sources.every((source: { note: unknown }) => source.note === null)).toBe(true);

    w.saved.set(SECURITY_KEYS.summary, {
      v: 1,
      at: "2027-01-04T04:00:00Z",
      repositories: {
        [SHOP.id]: { ...emptyRepoSummary("acme/shop"), sourceNotes: { "github-alerts": "Dependabot alerts are turned off in shop, so GitHub reports nothing there." } },
        [DOCS.id]: { ...emptyRepoSummary("acme/docs"), sourceNotes: { "github-alerts": "Dependabot alerts are turned off." } },
      },
    });
    const data = bodyOf(await http(asApp("GET", "/api/security/settings"), w.deps));
    const note = data.sources.find((source: { key: string }) => source.key === "github-alerts")?.note;
    expect(note).toBe(
      "Dependabot alerts are turned off in shop, so GitHub reports nothing there. Something stands in its way in 1 more repository too.",
    );
  });

  it("reads the notes as the summary checked them, and names a repository in full when owners differ", () => {
    const other = seen(77, "beta/app");
    const summaryOf = (repositories: Record<string, unknown>) =>
      readSummaryDoc({ v: 1, at: "2027-01-04T04:00:00Z", repositories: Object.fromEntries(Object.entries(repositories).map(([id, entry]) => [id, { ...emptyRepoSummary("x/y"), ...(entry as object) }])) });
    expect(sourceNotes(readSummaryDoc(null), [SHOP])).toEqual({});
    expect(sourceNotes(summaryOf({ [SHOP.id]: { sourceNotes: ["no"] } }), [SHOP])).toEqual({});
    expect(sourceNotes(summaryOf({ [SHOP.id]: { sourceNotes: { trivy: 3, osv: "" } } }), [SHOP])).toEqual({});
    expect(sourceNotes(summaryOf({ 77: { sourceNotes: { trivy: "No image to scan." } } }), [SHOP, other])).toEqual({
      trivy: "beta/app: No image to scan.",
    });
    // A repository the App no longer sees is not named.
    expect(sourceNotes(summaryOf({ 999: { sourceNotes: { trivy: "x" } } }), [SHOP])).toEqual({});
  });
});
