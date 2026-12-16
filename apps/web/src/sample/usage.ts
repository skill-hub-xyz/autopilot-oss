import {
  addToRollup,
  billingDays,
  codexCharged,
  codexCostUsd,
  withBillingFailed,
  withBillingRead,
  runLost,
  runOpened,
  usagePage,
  isUsagePeriod,
  type AgentSignIn,
  type CodexCharged,
  type CostRow,
  type FreshRead,
  type LimitReading,
  type LimitWait,
  type LimitWindow,
  type PlanLimitView,
  type ReadingFrom,
  type RollupRun,
  type SessionUsage,
  type UsageCompany,
  type UsagePeriod,
  type UsageRollup,
  type UsageStep,
  type UsageTokens,
  type UsageRow,
  type UsageView,
  EVERYONE_VIEW,
  VIEW_PARAM,
  mergeRollups,
  personInView,
  planWindows,
  usageWindow,
  type PersonNumbers,
  type PlanRow,
  type SignInKind,
  peopleUse,
  whoseTicket,
  teamIndex,
  type KeptReading,
  type Owner,
  type PlanId,
  type PlanUse,
  type UsagePeople,
} from "@autopilot/core/screens";
import type { SampleRoute } from "./registry";
import { sampleIdOf, sampleLoginOf, sampleNameOf, sampleRole, sampleSignedInAs, sampleTeamLinks } from "./team";

/**
 * The Usage page (GET /api/usage), made up: six weeks of invented runs put through the real
 * roll-up and its ledger (core's usage-rollup.ts and weekly-ledger.ts), so every figure adds up
 * as it would on a real server. The plan's weekly share rises while runs go and, now and then,
 * outside them. `?sample=` picks a case:
 * - none: six weeks recorded over two calendar months, two runs going, one lost; Claude Code on a
 *   plan that reports one window (the week), read two minutes ago, so no run waited (only the
 *   three-window plan has five-hour waits); Codex on an API key, its use
 *   recorded only for the last nine days, the reviews before that counted;
 * - `windows`: a plan that reports three windows (five hours, the week, the week for Opus);
 * - `reading`: a fresh read under way over a reading three hours old, taken during a run;
 * - `failed`: the fresh read failed, and the three-hour-old reading stays;
 * - `reset`: the reading is from last night, and the week has reset since;
 * - `renewed`: the plan renewed its allowance yesterday, before its weekly reset, after a hot week
 *   ran close to the limit: over seven days more than one week's limit was used;
 * - `past`: the runs before the last twelve days were filled in from the past, their steps not
 *   told apart;
 * - `codexnone`: Codex reviewed many times before its use was recorded, and nothing is recorded since;
 * - `apikey` (or `tokens`): Claude Code on an API key: no plan, a cost at list prices;
 * - `firstday`: recording began this morning;
 * - `empty`: the first day: each sign-in as saved in Settings, none seen in a run, no reading
 *   (the plan is being read), and no use;
 * - `unread`: the sums could not be read.
 * Codex's cost: with no OpenAI admin key saved, its estimate and the line that says how to see what
 * OpenAI charged (every case above); `charged`: OpenAI's billing read 12 minutes ago, Autopilot's
 * key and the account's other keys, from 30 days back; `chargefailed`: the same, read three hours
 * ago, the last read refused; `choose`: an admin key, and Autopilot's key not told apart.
 * Each person's use (the people table, the charts by person and one person's runs) is put
 * through the real code too (core's usage-people.ts), with each ticket's person by the one rule:
 * the shared plan's tickets are mostly sample-approver's and sample-lead's by their Linear
 * assignee, one in ten is unassigned and web-dev sent it, one in twenty is unassigned, sent by
 * nobody and sample-lead's as its creator, and one in twenty is nobody's; each own plan's tickets
 * are its person's.
 * Every ticket, repository, figure and time is invented.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const REPOS = ["example-org/backend", "example-org/mobile", "example-org/web"] as const;
/**
 * Generic engineering tickets, by repository: a change and what it is to, put together so that no
 * two tickets share a title. The i-th ticket of a repository takes change i % 8 and thing
 * (i + floor(i / 8)) % 7: 56 different titles each, and 7 and 9 have no factor in common.
 */
const TITLE_PARTS: Record<(typeof REPOS)[number], { changes: readonly string[]; things: readonly string[] }> = {
  "example-org/backend": {
    changes: ["Paginate", "Cache", "Add an index for", "Validate the input of", "Log slow calls to", "Rate-limit", "Retry failures in", "Add metrics to"],
    things: ["the orders endpoint", "the search API", "the nightly export", "webhook deliveries", "the billing job", "the audit log", "the user import"],
  },
  "example-org/mobile": {
    changes: ["Fix the layout of", "Add pull to refresh to", "Keep the scroll position on", "Support dark mode on", "Cut the load time of", "Show an offline state on", "Add haptics to", "Fix the keyboard covering"],
    things: ["the inbox", "the settings screen", "the login form", "the profile screen", "the photo picker", "the onboarding flow", "the search screen"],
  },
  "example-org/web": {
    changes: ["Lazy-load", "Add an empty state to", "Fix focus order in", "Pin the headers of", "Debounce the filters on", "Add a copy button to", "Remember the sort order of", "Add keyboard shortcuts to"],
    things: ["the dashboard", "the reports page", "the share dialog", "the activity feed", "the members table", "the billing page", "the code viewer"],
  },
};
function titleFor(repo: (typeof REPOS)[number], i: number): string {
  const { changes, things } = TITLE_PARTS[repo];
  return `${changes[i % changes.length]} ${things[(i + Math.floor(i / changes.length)) % things.length]}`;
}

/** Codex's use is recorded for the last this many days of the sample: the reviews before are only counted. */
const CODEX_RECORDED_DAYS = 9;
const today = (now: number) => now - (now % DAY);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addTokens = (a: UsageTokens, b: UsageTokens): UsageTokens => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
});

/** A week's limit per dollar at API prices: a $3 run takes about 3.6% of the week. */
const SHARE_PER_USD = 0.012;

interface SampleRun {
  id: string;
  ticket: string;
  repo: (typeof REPOS)[number];
  from: number;
  to: number;
  sessions: SessionUsage[];
  cost: number;
  waits: LimitWait[];
  lost?: boolean;
  going?: boolean;
}

/** A small, steady stand-in for chance: the same page every time. */
function seeded(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

function claude(step: UsageStep, cost: number, opus: boolean, n: number): SessionUsage {
  return {
    company: "anthropic",
    step,
    model: opus ? "claude-opus-5-5" : "claude-sonnet-5-5",
    effort: opus ? "max" : "high",
    costUsd: Math.round(cost * 100) / 100,
    tokens: { input: 1_200 + (n % 5) * 300, output: Math.round(cost * 9_000), cacheRead: Math.round(cost * 520_000), cacheWrite: Math.round(cost * 18_000) },
    turns: 8 + (n % 20),
    ms: Math.round(cost * 4 * MINUTE),
  };
}

function codex(n: number): SessionUsage {
  const tokens = { input: 14_000 + (n % 5) * 1_500, output: 4_000 + (n % 3) * 700, cacheRead: 30_000 + (n % 4) * 2_000, cacheWrite: 0 };
  return { company: "openai", step: "code_review", model: "gpt-5.6-sol", effort: "high", costUsd: codexCostUsd("gpt-5.6-sol", tokens), tokens, turns: 1, ms: 50_000 };
}

/** Six weeks of runs, three or four a working day, some at once; outside use most evenings. */
function sampleRuns(now: number, { firstDay = false, fiveHour = false, pastBefore = null, own = null }: SampleOptions): { runs: SampleRun[]; outside: { at: number; share: number }[] } {
  const random = seeded(own?.seed ?? 17);
  const today = now - (now % DAY);
  const days = firstDay ? 1 : 42;
  const runs: SampleRun[] = [];
  const outside: { at: number; share: number }[] = [];
  let n = 0;
  for (let d = days - 1; d >= 0; d--) {
    const start = today - d * DAY;
    const weekday = new Date(start).getUTCDay();
    const count = firstDay
      ? 2
      : weekday === 0 || weekday === 6
        ? random() < (own ? 0.2 : 0.5)
          ? 1
          : 0
        : own
          ? Math.floor(random() * 3)
          : 3 + Math.floor(random() * 2);
    for (let i = 0; i < count; i++) {
      n++;
      const from = firstDay ? now - (5 - i * 3) * HOUR : start + 7 * HOUR + random() * 9 * HOUR;
      // Nothing starts in the future: the day's later runs are not sent yet.
      if (from > now - 10 * MINUTE) continue;
      const length = (40 + random() * 110) * MINUTE;
      const opus = random() < 0.82;
      // Most tickets take one run; some take two.
      const key = `ENG-${(own?.ticketsFrom ?? 1600) + Math.floor(n * 0.8)}`;
      const steps: [UsageStep, number][] = [["work", 1.2 + random() * 2.6]];
      if (random() < 0.35) steps.unshift(["plan", 0.4 + random() * 0.8]);
      if (random() < 0.3) steps.push(["tests", 0.2 + random() * 0.5]);
      if (random() < 0.15) steps.push(["checks", 0.1 + random() * 0.3]);
      if (random() < 0.25) steps.push(["review", 0.3 + random() * 0.6]);
      const stepped = steps.map(([step, cost]) => claude(step, opus ? cost : cost * 0.4, opus, n));
      // A run filled in from the past: its use is known, its steps are not.
      const past = pastBefore !== null && from < pastBefore;
      const claudeUse = past ? [{ ...stepped[0]!, step: "past_run" as UsageStep, costUsd: Math.round(stepped.reduce((sum, one) => sum + (one.costUsd ?? 0), 0) * 100) / 100 }] : stepped;
      const sessions = [...claudeUse, codex(n)];
      const cost = sessions.filter((one) => one.company === "anthropic").reduce((sum, one) => sum + (one.costUsd ?? 0), 0);
      const waits: LimitWait[] =
        fiveHour && !firstDay && n % 7 === 3 ? [{ step: "work", from: from + length / 3, to: from + length / 3 + (25 + (n % 4) * 20) * MINUTE, window: "five_hour" }] : [];
      const to = from + length + waits.reduce((sum, one) => sum + (one.to! - one.from), 0);
      const going = d === 0 && to > now;
      runs.push({ id: own ? `sample-own-${own.seed}-${n}` : `sample-run-${n}`, ticket: key, repo: REPOS[Number(key.slice(4)) % 3]!, from, to: going ? now + HOUR : to, sessions, cost, waits, lost: !firstDay && n % 37 === 20, going });
    }
    if (!firstDay && random() < 0.75) outside.push({ at: start + (18 + random() * 4) * HOUR, share: 0.01 + random() * 0.03 });
  }
  // Two runs going now, started within the hour.
  if (!firstDay && !own) {
    for (const [i, repo] of [REPOS[0], REPOS[2]].entries()) {
      runs.push({ id: `sample-going-${i}`, ticket: `ENG-${1700 + i}`, repo, from: now - (50 - i * 30) * MINUTE, to: now + HOUR, sessions: [], cost: 2, waits: [], going: true });
    }
  }
  return { runs, outside };
}

/** How a sample's six weeks go. */
export interface SampleOptions {
  /** Recording began this morning. */
  firstDay?: boolean;
  /** The plan reports a five-hour window too, and runs wait on it now and then: a plan of the week alone has no such waits. */
  fiveHour?: boolean;
  /** Epoch ms: the plan renewed its allowance then, within the current week, after it ran close to the week's limit. */
  renewAt?: number | null;
  /** Epoch ms: runs started before it were filled in from the past, their steps not told apart. */
  pastBefore?: number | null;
  /** Codex's use is recorded only from now: every review before is only counted. */
  codexNone?: boolean;
  /** A person's own plan (Team, step 4): their runs, fewer, from their own chance, and none going now. */
  own?: { seed: number; ticketsFrom: number } | null;
}

export interface SampleUsage {
  doc: UsageRollup | null;
  /** Each run's readings, kept as the plan's limit doc keeps them: whose runs used the week. */
  readings: KeptReading[];
  /** The plan's newest reading of the weekly window: the meter shows it, and the page's week ends at it. */
  weekly: { share: number; at: number; resetsAt: number } | null;
}

/** The roll-up the runs would leave, put through the real code. */
export function sampleRollup(now: number, options: SampleOptions | boolean = {}): SampleUsage {
  const opts: SampleOptions = typeof options === "boolean" ? { firstDay: options } : options;
  const { firstDay = false, fiveHour = false, renewAt = null, codexNone = false } = opts;
  const { runs, outside } = sampleRuns(now, opts);
  const reset = now + 3 * DAY + 5 * HOUR;
  const resetOf = (t: number) => reset - Math.floor((reset - t) / WEEK) * WEEK;
  // The renewed week ran hot: before the renewal its runs took this much more of it, up to the limit's edge.
  const renewedWeek = renewAt === null ? null : resetOf(renewAt);
  const RENEWED_HOT = 3.2;
  // The weekly share at t: what the runs took, spread over each run's time, and the outside use, since the allowance began.
  const share = (t: number) => {
    const renewed = renewAt !== null && t >= renewAt && resetOf(t) === renewedWeek;
    const begins = renewed ? renewAt : resetOf(t) - WEEK;
    const hot = renewAt !== null && !renewed && resetOf(t) === renewedWeek ? RENEWED_HOT : 1;
    let sum = 0;
    for (const run of runs) {
      const a = Math.max(run.from, begins);
      const b = Math.min(run.to, t);
      if (b > a) sum += (run.cost * SHARE_PER_USD * hot * (b - a)) / (run.to - run.from);
    }
    for (const one of outside) if (one.at >= begins && one.at <= t) sum += one.share;
    return Math.min(0.99, Math.round(sum * 1e4) / 1e4);
  };
  const reading = (t: number): LimitReading => ({
    at: t,
    status: "allowed",
    limiting: fiveHour ? "five_hour" : "seven_day",
    windows: [
      ...(fiveHour ? [{ name: "five_hour", share: 0.2 + ((t / HOUR) % 5) * 0.12, resetsAt: t + 2 * HOUR, status: "allowed" }] : []),
      { name: "seven_day", share: share(t), resetsAt: resetOf(t), status: "allowed" },
    ],
  });
  type Step = { at: number; open?: SampleRun; end?: SampleRun };
  const steps: Step[] = [...runs.map((run) => ({ at: run.from, open: run })), ...runs.filter((run) => !run.going).map((run) => ({ at: run.to, end: run }))].sort(
    (a, b) => a.at - b.at,
  );
  // Each ticket its own title, of its first run's repository.
  const titles = new Map<string, string>();
  const perRepo = new Map<string, number>();
  const titleOf = (key: string, repo: (typeof REPOS)[number]) => {
    if (!titles.has(key)) {
      const i = perRepo.get(repo) ?? 0;
      perRepo.set(repo, i + 1);
      titles.set(key, titleFor(repo, i));
    }
    return titles.get(key)!;
  };
  // Codex's use is recorded only for the last few days: the reviews before ran, their tokens were not kept.
  const codexFrom = firstDay ? 0 : codexNone ? now + DAY : today(now) - CODEX_RECORDED_DAYS * DAY;
  const unrecorded = { runs: 0, calls: 0 };
  const runUses: RollupRun[] = [];
  const calls = new Map<string, number>();
  const used = (runId: string, ticket: string | null, title: string | null, when: number, sessions: readonly SessionUsage[]) => {
    const at = Math.round(when);
    for (const company of ["anthropic", "openai"] as const) {
      const mine = sessions.filter((one) => one.company === company);
      if (mine.length === 0) continue;
      for (const one of mine) {
        const key = `${dayOf(at)}|${company}|${one.model ?? ""}`;
        calls.set(key, (calls.get(key) ?? 0) + 1);
      }
      const costs = mine.map((one) => one.costUsd);
      runUses.push({
        company,
        runId,
        ticket,
        title,
        at,
        costUsd: costs.every((one) => one === null) ? null : costs.reduce<number>((sum, one) => sum + (one ?? 0), 0),
        costMissing: costs.filter((one) => one === null).length,
        tokens: mine.reduce((sum, one) => addTokens(sum, one.tokens), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
        calls: mine.length,
      });
    }
  };
  let doc: UsageRollup | null = null;
  const kept: KeptReading[] = [];
  for (const step of steps) {
    if (step.open) {
      const run = step.open;
      doc = runOpened(doc, run.id, step.at, { key: run.ticket, title: titleOf(run.ticket, run.repo), repo: run.repo }) ?? doc;
      continue;
    }
    const run = step.end!;
    if (run.lost) {
      doc = runLost(doc, run.id, run.to) ?? doc;
      continue;
    }
    const readings = [reading(run.from + MINUTE), reading((run.from + run.to) / 2), reading(run.to - MINUTE)];
    kept.push(...readings.map((one) => ({ ...one, runId: run.id, from: "run" as const, ticket: run.ticket })));
    const unkept = run.to < codexFrom && run.sessions.some((one) => one.company === "openai");
    if (unkept) {
      unrecorded.runs += 1;
      unrecorded.calls += run.sessions.filter((one) => one.company === "openai").length;
    }
    const sessions = run.sessions.filter((one) => !unkept || one.company !== "openai").map((one, i) => (i === 0 ? { ...one, limits: readings } : one));
    doc = addToRollup(doc, run.id, run.to, sessions, { ticket: run.ticket, repo: run.repo, waits: run.waits, readings }) ?? doc;
    used(run.id, run.ticket, titleOf(run.ticket, run.repo), run.to, sessions);
    // Now and then a pull request explained: Claude Code in a task of no run.
    if (Number(run.id.split("-").at(-1)) % 6 === 0) {
      const explained = { ...claude("explain_task", 0.35, false, 1) };
      doc = addToRollup(doc, `${run.id}-explain`, run.to + 5 * MINUTE, [explained], { ticket: null, repo: run.repo, waits: [] }) ?? doc;
      used(`${run.id}-explain`, null, null, run.to + 5 * MINUTE, [explained]);
    }
  }
  if (doc !== null) {
    // What the records builder's worker keeps beside the sums: each run's use, the calls a day, and Codex's reviews before recording.
    const kept = new Set(doc.days.map((day) => day.day));
    doc = {
      ...doc,
      days: doc.days.map((day) => ({ ...day, models: day.models.map((one) => ({ ...one, calls: calls.get(`${day.day}|${one.company}|${one.model ?? ""}`) ?? one.runs })) })),
      runUses: runUses.filter((one) => kept.has(dayOf(one.at))),
      unrecorded: unrecorded.calls > 0 ? { openai: { ...unrecorded, before: dayOf(Math.min(codexFrom, now)) } } : {},
    };
  }
  // The meter's reading: 37 minutes ago, while runs go, newer and higher than the ledger's last
  // stretch (the last hand-in). The page adds the rise between them as not told apart (core's
  // weekOf), so this week's dot and the meter say the same.
  const at = now - 37 * MINUTE;
  return { doc, readings: kept, weekly: doc === null ? null : { share: share(at), at, resetsAt: resetOf(at) } };
}

export const USAGE_SCENARIOS = [
  "windows",
  "reading",
  "failed",
  "reset",
  "renewed",
  "past",
  "codexnone",
  "apikey",
  "tokens",
  "firstday",
  "empty",
  "unread",
  "charged",
  "chargefailed",
  "choose",
] as const;

/** The made-up key Autopilot's Codex runs with on the made-up account. */
const SAMPLE_KEY = "key_sample_codex";

/**
 * What OpenAI's billing would say of the last 30 days: Autopilot's key a few reviews a working
 * day, a little above the estimate (its cache writes are dearer than the estimate prices them),
 * and the account's other keys, used now and then, a charge of no key once.
 */
function sampleCharged(scenario: string | null, now: number, days: number): CodexCharged {
  if (scenario !== "charged" && scenario !== "chargefailed" && scenario !== "choose") return codexCharged({ doc: null, keyDoc: null, adminSet: false, nowMs: now, days });
  const keyDoc = {
    v: 1 as const,
    keyId: scenario === "choose" ? null : SAMPLE_KEY,
    name: scenario === "choose" ? null : "codex-reviews",
    how: scenario === "choose" ? null : ("matched" as const),
    admin: "sample",
    codex: "sample",
    at: now - 3 * DAY,
    choices: scenario === "choose" ? [{ id: "key_a", name: "laptop", project: "Default project" }, { id: SAMPLE_KEY, name: "codex-reviews", project: "Reviews" }] : [],
    failed: null,
  };
  const random = seeded(29);
  const costs: CostRow[] = [];
  const usage: UsageRow[] = [];
  const start = dayOf(today(now) - 29 * DAY);
  for (let d = 29; d >= 0; d--) {
    const day = dayOf(today(now) - d * DAY);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const reviews = weekday === 0 || weekday === 6 ? (random() < 0.5 ? 1 : 0) : 3 + Math.floor(random() * 3);
    // Today is under way: a part of the day's reviews so far.
    const count = d === 0 ? Math.max(1, Math.floor(reviews / 2)) : reviews;
    if (count > 0) {
      const input = count * (15_000 + Math.floor(random() * 3_000));
      const cached = count * (32_000 + Math.floor(random() * 4_000));
      const output = count * (4_500 + Math.floor(random() * 800));
      usage.push({ day, keyId: SAMPLE_KEY, model: "gpt-5.6-sol", tokens: { input, output, cacheRead: cached, cacheWrite: 0 }, requests: count * 3 });
      costs.push({ day, keyId: SAMPLE_KEY, item: "gpt-5.6-sol, input", model: "gpt-5.6-sol", usd: (input * 5) / 1e6 });
      costs.push({ day, keyId: SAMPLE_KEY, item: "gpt-5.6-sol, cached input", model: "gpt-5.6-sol", usd: (cached * 0.5) / 1e6 });
      costs.push({ day, keyId: SAMPLE_KEY, item: "gpt-5.6-sol, output", model: "gpt-5.6-sol", usd: (output * 30) / 1e6 });
    }
    if (random() < 0.4) costs.push({ day, keyId: "key_other", item: "gpt-5.6-terra, input", model: "gpt-5.6-terra", usd: 0.6 + random() * 3 });
  }
  costs.push({ day: dayOf(today(now) - 11 * DAY), keyId: null, item: "vector store", model: null, usd: 0.35 });
  const read = withBillingRead(null, { keyId: SAMPLE_KEY, start, days: billingDays(costs, usage, SAMPLE_KEY, start), at: now - (scenario === "chargefailed" ? 3 * HOUR : 12 * MINUTE) });
  const doc = scenario === "chargefailed" ? withBillingFailed(read, now - 20 * MINUTE, "OpenAI refused the admin key, so what OpenAI charged could not be read.") : read;
  return codexCharged({ doc, keyDoc, adminSet: true, nowMs: now, days });
}

/** The sample's six weeks for a case. */
function optionsOf(scenario: string | null, now: number): SampleOptions {
  return {
    firstDay: scenario === "firstday",
    fiveHour: scenario === "windows",
    renewAt: scenario === "renewed" ? now - 30 * HOUR : null,
    pastBefore: scenario === "past" ? today(now) - 12 * DAY : null,
    codexNone: scenario === "codexnone",
  };
}

const IDLE: FreshRead = { state: "idle", at: null, failed: null };

/** The plan's status as the page has it, for a case: the windows the plan reports, when and where it was read, and the fresh read. */
function sampleLimit(scenario: string | null, weekly: SampleUsage["weekly"], now: number): PlanLimitView {
  if (scenario === "apikey" || scenario === "tokens") return { billing: "tokens", reading: null, from: null, fresh: IDLE, read: true };
  if (scenario === "empty") return { billing: "subscription", reading: null, from: null, fresh: { state: "reading", at: now - 20_000, failed: null }, read: true };
  if (weekly === null) return { billing: "subscription", reading: null, from: null, fresh: IDLE, read: true };
  // The newest reading: read by the read-the-plan task two minutes ago; a run's, three hours ago; or last night's.
  const old = scenario === "reading" || scenario === "failed";
  const at = scenario === "reset" ? now - 22 * HOUR : old ? now - 3 * HOUR : now - 2 * MINUTE;
  const from: ReadingFrom = old || scenario === "reset" ? { kind: "run", ticket: "ENG-1688" } : { kind: "read", ticket: null };
  const week: LimitWindow = { name: "seven_day", share: shareAt(weekly, at), resetsAt: scenario === "reset" ? now - 9 * HOUR : weekly.resetsAt, status: "allowed" };
  const windows: LimitWindow[] =
    scenario === "windows"
      ? [
          { name: "five_hour", share: 0.34, resetsAt: now + 2 * HOUR + 40 * MINUTE, status: "allowed" },
          week,
          { name: "seven_day_opus", share: Math.min(1, (week.share ?? 0) * 1.15), resetsAt: week.resetsAt, status: "allowed" },
        ]
      : [week];
  const fresh: FreshRead =
    scenario === "reading"
      ? { state: "reading", at: now - 25_000, failed: null }
      : scenario === "failed"
        ? { state: "failed", at: now - 4 * MINUTE, failed: "The plan did not answer within two minutes." }
        : IDLE;
  return { billing: "subscription", reading: { at, status: "allowed", limiting: null, windows }, from, fresh, read: true };
}

/** The weekly share at a moment, from the sample's runs: the newest reading's, or the same line before it. */
const shareAt = (weekly: NonNullable<SampleUsage["weekly"]>, at: number) => (at >= weekly.at ? weekly.share : weekly.share * Math.max(0.5, 1 - (weekly.at - at) / (4 * DAY)));

/** How each agent signs in, for a case: seen in a run, or as saved in Settings before any run. */
function sampleSignIns(scenario: string | null, now: number): AgentSignIn[] {
  const saved = (company: UsageCompany, kind: AgentSignIn["kind"]): AgentSignIn => ({ company, kind, how: "saved", at: now - 3 * HOUR });
  if (scenario === "empty") return [saved("anthropic", "subscription"), saved("openai", "api_key")];
  const claude = scenario === "apikey" || scenario === "tokens" ? "api_key" : "subscription";
  return [
    { company: "anthropic", kind: claude, how: "seen", at: now - 19 * MINUTE },
    { company: "openai", kind: "api_key", how: "seen", at: now - 8 * MINUTE },
  ];
}

export function sampleUsagePage(scenario: string | null, days: UsagePeriod, now = Date.now()): UsageView {
  const signIn = sampleSignIns(scenario, now);
  const charged = sampleCharged(scenario, now, days);
  if (scenario === "empty") return { limit: sampleLimit(scenario, null, now), page: usagePage(null, now, days), signIn, charged };
  const { doc, weekly } = sampleRollup(now, optionsOf(scenario, now));
  if (scenario === "unread") return { limit: { billing: "subscription", reading: null, from: null, fresh: IDLE, read: false }, page: null, signIn, charged };
  const limit = sampleLimit(scenario, weekly, now);
  const page = usagePage(doc, now, days, limit.billing === "subscription" ? limit.reading : null);
  // The week reset since the newest reading, and nothing has read the new one.
  return { limit, page: scenario === "reset" ? { ...page, week: null } : page, signIn, charged };
}

// Each person's plan (Team, step 4), as the server answers for a view (apps/api/src/usage-plans.ts).

/** The plans of their own in the sample, by login: sample-dev on a Claude plan, backend-dev on an API key. Mobile-dev has none. */
const OWN_PLANS: Readonly<Record<string, { seed: number; ticketsFrom: number; kind: "subscription" | "api_key" }>> = {
  "sample-dev": { seed: 29, ticketsFrom: 1800, kind: "subscription" },
  "backend-dev": { seed: 41, ticketsFrom: 1900, kind: "api_key" },
};

/** Whether a case is the Usage page's own: those keep the shared plan alone, as before teams. */
const usageCase = (scenario: string | null) => scenario !== null && (USAGE_SCENARIOS as readonly string[]).includes(scenario);

/** One person's own plan: their runs' sums, and the reading their runs took of it. */
function ownPlan(login: string, now: number, days: UsagePeriod): { doc: UsageRollup | null; limit: PlanLimitView; signIn: AgentSignIn; readings: KeptReading[] } {
  const own = OWN_PLANS[login]!;
  const { doc, weekly, readings } = sampleRollup(now, { own });
  const signIn: AgentSignIn = { company: "anthropic", kind: own.kind, how: "seen", at: now - 3 * HOUR };
  if (own.kind === "api_key") return { doc, signIn, readings, limit: { billing: "tokens", reading: null, from: null, fresh: IDLE, read: true } };
  const at = now - 3 * HOUR;
  const week: LimitWindow = { name: "seven_day", share: weekly === null ? 0 : shareAt(weekly, at), resetsAt: weekly?.resetsAt ?? now + 2 * DAY, status: "allowed" };
  const limit: PlanLimitView = {
    billing: "subscription",
    reading: { at, status: "allowed", limiting: null, windows: [{ name: "five_hour", share: 0.12, resetsAt: now + 90 * MINUTE, status: "allowed" }, week] },
    from: { kind: "run", ticket: `ENG-${own.ticketsFrom + 4}` },
    fresh: IDLE,
    read: true,
  };
  void days;
  return { doc, signIn, limit, readings };
}

/** The Linear account a shared-plan ticket is assigned to, by its number; null: unassigned. */
function sharedAssignee(number: number): string | null {
  const tenth = number % 10;
  return tenth <= 5 ? "lin-approver" : tenth <= 7 ? "lin-lead" : null;
}

/**
 * Each person's use, through the real code: every plan's runs and readings, each ticket's person
 * by the one rule (core's whose.ts). `only`: one person's page; left out, Everyone's table.
 */
function samplePeopleUse(now: number, days: UsagePeriod, scenario: string | null, only?: { id: number; login: string }): UsagePeople {
  const team = sampleTeamLinks();
  const index = teamIndex(team);
  const shared = sampleRollup(now, optionsOf(scenario, now));
  const plans = new Map<PlanId, PlanUse>([["shared", { doc: shared.doc, kind: "subscription", readings: shared.readings }]]);
  const owners = new Map<string, Owner | null>();
  const keys = (doc: UsageRollup | null) => new Set((doc?.runUses ?? []).flatMap((one) => (one.ticket ? [one.ticket] : [])));
  for (const key of keys(shared.doc)) {
    const number = Number(key.slice(4));
    // One in ten is unassigned and web-dev sent it; of the rest unassigned and sent by nobody, half
    // were created by sample-lead (theirs), half by someone outside the team (nobody's).
    const assignee = sharedAssignee(number);
    const sender = assignee === null && number % 10 === 8 ? "web-dev" : null;
    const creator = number % 20 === 9 ? "lin-lead" : "lin-outside";
    owners.set(key, whoseTicket({ assignee, sender, creator }, index));
  }
  for (const login of Object.keys(OWN_PLANS)) {
    const id = sampleIdOf(login)!;
    const own = ownPlan(login, now, days);
    plans.set(id, { doc: own.doc, kind: OWN_PLANS[login]!.kind, readings: own.readings });
    const linear = team.find((one) => one.id === id)?.linear ?? null;
    for (const key of keys(own.doc)) owners.set(key, whoseTicket({ assignee: linear, sender: login }, index));
  }
  return peopleUse({ plans, owners, team, nowMs: now, days, money: true, ...(only ? { only } : {}) });
}

/** A plan's row on an admin's Everyone. */
function planRow(plan: PlanRow["plan"], login: string | null, name: string | null, kind: SignInKind, doc: UsageRollup | null, limit: PlanLimitView, now: number, days: UsagePeriod): PlanRow {
  const claude = usageWindow(doc, now, days).companies.find((one) => one.company === "anthropic");
  return {
    plan,
    login,
    name,
    kind,
    ...planWindows(limit.reading, now),
    readAt: limit.reading?.at ?? null,
    runs: claude?.runs ?? 0,
    costUsd: claude?.costUsd ?? null,
    costMissing: claude?.costMissing ?? 0,
  };
}

/** A person's plan this week and their own money this month, as Settings, Team shows them (apps/api/src/web/team/numbers.ts). */
export function samplePlanNumbers(login: string, now = Date.now()): Pick<PersonNumbers, "plan" | "kind" | "week" | "month"> {
  const own = OWN_PLANS[login];
  if (own) {
    const plan = ownPlan(login, now, 30);
    const month = new Date(now).toISOString().slice(0, 7);
    const sum = (company: UsageCompany) => {
      const models = (plan.doc?.days ?? []).filter((day) => day.day.startsWith(month)).flatMap((day) => day.models.filter((one) => one.company === company));
      const known = models.filter((one) => one.costUsd !== null);
      return { costUsd: known.length === 0 ? null : Math.round(known.reduce((total, one) => total + one.costUsd!, 0) * 100) / 100, missing: 0 };
    };
    return { plan: "person", kind: own.kind, week: planWindows(plan.limit.reading, now).week, month: { claude: own.kind === "api_key" ? sum("anthropic") : null, codex: sum("openai") } };
  }
  // The shared token is sample-approver's, set at install: their runs use it.
  if (login === "sample-approver") return { plan: "shared", kind: "subscription", week: planWindows(sampleUsagePage(null, 30, now).limit.reading, now).week, month: { claude: null, codex: null } };
  return { plan: "none", kind: null, week: null, month: { claude: null, codex: null } };
}

/** The Usage page for whoever the address's view names, as the server cuts it. */
export function sampleUsageFor(scenario: string | null, days: UsagePeriod, view: string | null, now = Date.now()): UsageView {
  const admin = sampleRole(scenario) === "admin";
  const me = sampleSignedInAs(scenario);
  const meId = sampleIdOf(me)!;
  const picked = admin ? personInView(view) : null;
  const whose = picked !== null && picked !== meId && sampleLoginOf(picked) !== null ? picked : null;
  const shared = sampleUsagePage(scenario, days, now);
  const team = !usageCase(scenario);
  const others = team ? Object.keys(OWN_PLANS).sort((a, b) => a.localeCompare(b)) : [];
  if (admin && view === EVERYONE_VIEW) {
    const plans = others.map((login) => ({ login, ...ownPlan(login, now, days) }));
    const sharedDoc = usageCase(scenario) || scenario === "unread" ? null : sampleRollup(now, optionsOf(scenario, now)).doc;
    const merged = mergeRollups([sharedDoc, ...plans.map((one) => one.doc)].filter((doc): doc is UsageRollup => doc !== null));
    const rows: PlanRow[] = [
      planRow("shared", null, null, "subscription", sharedDoc, shared.limit, now, days),
      ...plans.map((one) => planRow(sampleIdOf(one.login)!, one.login, sampleNameOf(sampleIdOf(one.login)!), OWN_PLANS[one.login]!.kind, one.doc, one.limit, now, days)),
    ];
    return {
      ...shared,
      page: shared.page === null || !team ? shared.page : usagePage(merged, now, days, null),
      shown: { view: "everyone", canSwitch: true, person: null, plan: null, codex: "whole", plans: rows },
      ...(team && shared.page !== null ? { people: samplePeopleUse(now, days, scenario) } : {}),
    };
  }
  // An admin picked someone the team does not keep: said so, never another page in their place.
  if (picked !== null && sampleLoginOf(picked) === null) {
    return { ...shared, shown: { view: "person", canSwitch: true, person: { id: picked, login: "" }, plan: { whose: "none", person: picked }, codex: "own", notInTeam: true } };
  }
  const login = whose === null ? me : sampleLoginOf(whose)!;
  const person = { id: whose ?? meId, login };
  const codex = admin && whose === null ? "whole" : "own";
  const shownView = whose === null ? "mine" : "person";
  // Their own runs by the one rule, whatever plan they ran on: a member's own, an admin's anyone's.
  const people = team && shared.page !== null ? { people: samplePeopleUse(now, days, scenario, person) } : {};
  // The shared token is sample-approver's, set at install: anyone else with none of their own has no plan.
  if (team && OWN_PLANS[login]) {
    const own = ownPlan(login, now, days);
    const page = usagePage(own.doc, now, days, own.limit.billing === "subscription" ? own.limit.reading : null);
    return {
      limit: own.limit,
      page,
      signIn: [own.signIn, ...shared.signIn.filter((one) => one.company !== "anthropic")],
      charged: null,
      shown: { view: shownView, canSwitch: admin, person, plan: { whose: "person", person: person.id }, codex },
      ...people,
    };
  }
  if (login === "sample-approver" || !team) {
    return { ...shared, shown: { view: shownView, canSwitch: admin, person, plan: { whose: "shared" }, codex }, ...people };
  }
  return {
    limit: { billing: "subscription", reading: null, from: null, fresh: IDLE, read: true },
    page: usagePage(null, now, days, null),
    signIn: [{ company: "anthropic", kind: null, how: null, at: null }, ...shared.signIn.filter((one) => one.company !== "anthropic")],
    charged: null,
    shown: { view: shownView, canSwitch: admin, person, plan: { whose: "none", person: person.id }, codex },
    ...people,
  };
}

export const USAGE_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/usage",
    answer: ({ scenario, query }) => {
      const days = Number(query.get("days") ?? "30");
      if (!isUsagePeriod(days)) return { status: 400, body: { error: "the period is 7, 30 or 70 days" } };
      return { status: 200, body: sampleUsageFor(scenario, days, query.get(VIEW_PARAM)) };
    },
  },
];
