/**
 * Made-up answers for Insights (GET /api/insights). Every ticket and person here is invented;
 * the people are plain handles. The page's one answer is added up here from a list of tickets,
 * each a run of stretches from Send to merged, so every total on the page is the sum of the bars
 * under it.
 *
 * As on a real installation, the oldest tickets are from before steps were recorded (a plain
 * bar), and from before who merged was recorded ("not recorded"). Whose a ticket is follows the
 * one rule (core's whose.ts): its Linear assignee, filled in for the past; a few are unassigned,
 * the sender's where Send was recorded, else sample-lead's for those they created in Linear, else
 * nobody's (they count under Everyone only).
 *
 * `?sample=` picks a case: none, a team of five; `solo`, one person; `first-week`, a few days
 * after Autopilot was set up; `none-shipped`, a period where nothing was merged; `tokens`, the
 * team paying Claude Code by the token; `unrecorded`, tickets nobody is assigned and nobody's
 * Send was recorded for (nobody's), and runs that did not say what they cost; `empty`, nothing sent yet; `error`; `stale`, the first
 * answer and then failures (what was loaded before stays); `slow`; `not-counted`, the flow's Open
 * and Ready not counted by Home yet; `old-count`, Home's newest count of them three days old.
 */
import type {
  BallKind,
  BallStretch,
  BallTicket,
  FlowBoard,
  FlowStage,
  FlowStep,
  InsightsCost,
  InsightsData,
  InsightsPeriod,
  ModelRow,
  PersonRow,
  PersonTurn,
  QualityWeek,
  StopReason,
  StopRow,
  Stuck,
} from "@autopilot/core/screens";
import { BALL_KINDS, EVERYONE_VIEW, NOBODY_WORDS, VIEW_PARAM, isInsightsPeriod, personInView, type InsightsShown, type PeopleRow } from "@autopilot/core/screens";
import type { SampleAnswer, SampleCall, SampleRoute } from "./registry";
import { sampleIdOf, sampleLoginOf, sampleNameOf, sampleRole, sampleSignedInAs } from "./team";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The signed-in person of the sample app, and the team around them: the sample team's people (team.ts). */
export const SELF = "sample-approver";
const LEAD = "sample-lead";
const TEAM = [SELF, LEAD, "sample-dev", "backend-dev", "mobile-dev"] as const;

const REPOS = ["example-org/backend", "example-org/mobile", "example-org/web"] as const;
type Repo = (typeof REPOS)[number];

const TITLES: Record<Repo, readonly string[]> = {
  "example-org/backend": [
    "Retry webhook deliveries with backoff",
    "Paginate the orders export endpoint",
    "Add an index for invoice lookups by account",
    "Move session tokens to signed cookies",
    "Rate-limit the password reset endpoint",
    "Drop the unused legacy reports table",
    "Return 404 instead of 500 for a missing project",
    "Log slow queries over 500 ms",
    "Make the nightly cleanup job idempotent",
    "Validate time zones on calendar events",
    "Upgrade the queue client and remove the shim",
    "Cache feature flags for 30 seconds",
  ],
  "example-org/mobile": [
    "Keep the draft when the app is backgrounded",
    "Fix the keyboard covering the comment box",
    "Show offline state on the inbox",
    "Add pull to refresh on the activity feed",
    "Crash on rotating the photo picker",
    "Deep link to a project from a push notification",
    "Respect the system text size in settings",
    "Debounce the search field",
    "Remember the last selected workspace",
    "Dark mode colours on the sign-in screen",
    "Retry uploads after the network comes back",
    "Haptics on long press in lists",
  ],
  "example-org/web": [
    "Sort the members table by last active",
    "Empty state for a project with no tasks",
    "Keyboard shortcut to open search",
    "Show the build number in the footer",
    "Fix focus order in the invite dialog",
    "Lazy-load the charts on the dashboard",
    "CSV import shows which rows failed",
    "Truncate long file names in the uploader",
    "Remember the table's column widths",
    "Billing page shows the next invoice date",
    "Copy link button on a shared view",
    "Hide archived projects from the switcher",
  ],
};

/**
 * Claude's use at API prices, per hour of its own work, by model and effort. Plausible, made up.
 * By the model's id, as the server gives it: the page names each, an earlier one (Sonnet 5.5) by its own name.
 */
const MODELS = [
  { model: "claude-opus-5-6", effort: "max", perHour: 4.6 },
  { model: "claude-sonnet-5-5", effort: "high", perHour: 1.4 },
] as const;

/** A small seeded random, so the sample is the same on every load. */
function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    between: (low: number, high: number) => low + next() * (high - low),
    chance: (share: number) => next() < share,
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T,
  };
}

/** Hours, to a tenth: stretches are short enough that minutes are not worth carrying. */
const tenth = (hours: number) => Math.max(0.1, Math.round(hours * 10) / 10);

/**
 * Records, counted back from now as on a real installation: steps inside a run were kept from
 * this many days ago (older bars are plain), and who sent and who merged with the button from
 * this many days ago (older ones are not recorded). A merge made outside Autopilot always names its person.
 */
const STEPS_SINCE_DAYS = 27;
const PEOPLE_SINCE_DAYS = 18;

interface Made extends BallTicket {
  asked: boolean;
  sentBack: boolean;
  rounds: number;
  testsCaught: number;
  checksFailed: boolean;
  stops: StopReason[];
  effort: string;
  cost: number;
  /** Who was asked to merge: the merge wait's person, before it is known who merged. */
  mergeBy: string;
}

interface Case {
  people: readonly string[];
  /** Days since the first Send. */
  age: number;
  /** Tickets sent a day, on average. */
  rate: number;
  seed: number;
}

const CASES: Record<string, Case> = {
  team: { people: TEAM, age: 200, rate: 0.85, seed: 11 },
  solo: { people: [SELF], age: 200, rate: 0.34, seed: 29 },
  "first-week": { people: [SELF], age: 4, rate: 0.9, seed: 5 },
};

/** Every ticket of a case, newest Send first, cut at now. */
function tickets(which: Case, now: number): Made[] {
  const random = seeded(which.seed);
  const made: Made[] = [];
  const used = new Set<string>();
  const solo = which.people.length === 1;
  let number = 1480;
  // Unassigned tickets nobody's Send was recorded for, from before the last 30 days: every other
  // one was created by the lead (theirs); the rest, and the last 30 days', are nobody's.
  let unrecorded = 0;
  for (let day = which.age; day >= 0; day--) {
    // Fewer at the weekend.
    const weekday = new Date(now - day * DAY).getUTCDay();
    const rate = weekday === 0 || weekday === 6 ? which.rate * 0.25 : which.rate * 1.25;
    let count = Math.floor(rate) + (random.chance(rate % 1) ? 1 : 0);
    // The first week has a few, all on its first days.
    if (which.age < 7) count = day >= 2 ? 1 : 0;
    for (let index = 0; index < count; index++) {
      const repo = random.pick(REPOS);
      let title = random.pick(TITLES[repo]);
      if (used.has(`${repo}:${title}`)) title = random.pick(TITLES[repo]);
      used.add(`${repo}:${title}`);
      if (used.size > 30) used.clear();
      const sender = random.pick(which.people);
      // A lead approves most plans in a team; otherwise the sender does.
      const lead = solo ? SELF : random.chance(0.6) ? SELF : random.chance(0.5) ? LEAD : sender;
      const merger = solo ? SELF : random.chance(0.45) ? sender : random.pick(which.people);
      const choice = random.chance(solo ? 0.85 : 0.7) ? MODELS[0] : MODELS[1];
      const sentHour = 8 + Math.floor(random.between(0, 9));
      const sentAt = now - day * DAY - (new Date(now).getUTCHours() - sentHour) * HOUR + Math.floor(random.between(0, 50)) * 60_000;
      // Nothing is sent in the future: today's later sends have not happened yet.
      if (sentAt > now - HOUR / 2) continue;

      const stretches: BallStretch[] = [];
      let at = 0;
      const push = (kind: BallKind, hours: number, who?: string, turn?: PersonTurn) => {
        const size = tenth(hours);
        stretches.push({ kind, from: Math.round(at * 10) / 10, hours: size, ...(who ? { who, turn } : {}) });
        at = Math.round((at + size) * 10) / 10;
      };
      const tail = (low: number, high: number, longShare: number, times: number) =>
        random.between(low, high) * (random.chance(longShare) ? times : 1);

      const asked = random.chance(0.2);
      const sentBack = random.chance(0.12);
      const limited = random.chance(solo ? 0.12 : 0.26);
      const rounds = random.chance(0.66) ? 0 : random.chance(0.7) ? 1 : random.chance(0.75) ? 2 : 3;
      const checksFailed = random.chance(0.16);
      const testsCaught = random.chance(0.38) ? 1 + Math.floor(random.between(0, 3)) : 0;
      const stops: StopReason[] = [];

      // Held behind a ticket that blocks it, or waiting for a place among the runs at once: nobody's turn.
      if (random.chance(0.08)) push("waiting", tail(0.5, 3, 0.3, 4));
      push("claude", random.between(0.2, 0.8));
      push("person", tail(0.2, 1.4, 0.25, 5), lead, "plan");
      if (sentBack) {
        push("claude", random.between(0.2, 0.5));
        push("person", tail(0.2, 2, 0.2, 4), lead, "plan");
      }
      push("claude", random.between(0.8, 2.4));
      if (limited) {
        stops.push("limit");
        push("limit", random.between(0.5, solo ? 2 : 3.4));
        push("claude", random.between(0.3, 1));
      }
      if (asked) {
        stops.push("question");
        push("person", tail(0.3, 3, 0.35, 5), sender, "question");
        push("claude", random.between(0.3, 1));
      }
      if (random.chance(0.06)) stops.push("tests");
      if (random.chance(0.05)) stops.push("conflict");
      if (random.chance(0.04)) stops.push("person");
      if (random.chance(0.03)) stops.push("checks");
      // A run that stopped for another reason waits for a person to send it again.
      if (random.chance(0.07)) {
        stops.push("other");
        push("person", tail(0.5, 4, 0.3, 4), sender, "again");
        push("claude", random.between(0.3, 1));
      }
      push("codex", random.between(0.2, 0.5));
      for (let round = 0; round < rounds; round++) {
        push("claude", random.between(0.3, 0.9));
        push("codex", random.between(0.15, 0.4));
      }
      push("checks", random.between(0.2, 0.6));
      if (checksFailed) {
        push("claude", random.between(0.2, 0.5));
        push("checks", random.between(0.2, 0.5));
      }
      push("person", tail(0.4, 4, 0.25, 5), merger, "merge");

      const claudeHours = stretches.filter((s) => s.kind === "claude").reduce((sum, s) => sum + s.hours, 0);
      // Older merges made with the button did not keep the person; one made outside Autopilot did.
      const peopleKept = day <= PEOPLE_SINCE_DAYS;
      const byButton = random.chance(0.7);
      const steps = day <= STEPS_SINCE_DAYS;
      // Whose turn the merge was is who merged: not recorded where the merge is not.
      const mergeWait = stretches.at(-1);
      if (!peopleKept && byButton && mergeWait?.turn === "merge") mergeWait.who = null;
      // Whose it is: the Linear assignee, the person who works it; a few in a team are unassigned,
      // the sender's where Send was recorded, else their creator's (the lead created some), else nobody's.
      const unassigned = !solo && number % 9 === 4;
      const owner = !unassigned || peopleKept ? sender : day > 30 && unrecorded++ % 2 === 0 ? LEAD : null;
      made.push({
        key: `ENG-${number++}`,
        title,
        repo,
        sender: owner,
        merged: { at: new Date(sentAt + at * HOUR).toISOString(), by: peopleKept || !byButton ? merger : null },
        mergeBy: merger,
        sentAt: new Date(sentAt).toISOString(),
        model: choice.model,
        effort: choice.effort,
        steps,
        stretches: steps ? stretches : plain(stretches),
        asked,
        sentBack,
        rounds,
        testsCaught,
        checksFailed,
        stops,
        cost: Math.round(claudeHours * choice.perHour * random.between(0.85, 1.15) * 100) / 100,
      });
    }
  }
  // Three pull requests that have waited days on a person: what Home's Open PRs hides.
  // And two sent today, still with Claude or waiting on the plan's approval.
  if (which.age > 30) {
    const reset = (ticket: Made | undefined, hoursAgo: number, waitedHours: number | null) => {
      if (!ticket) return;
      const sent = now - hoursAgo * HOUR;
      ticket.sentAt = new Date(sent).toISOString();
      const last = ticket.stretches[ticket.stretches.length - 1];
      if (last && waitedHours !== null) last.hours = tenth(hoursAgo - last.from + waitedHours);
      const end = ticket.stretches.reduce((most, s) => Math.max(most, s.from + s.hours), 0);
      ticket.merged = { at: new Date(sent + end * HOUR).toISOString(), by: ticket.merged?.by ?? null };
    };
    reset(made[made.length - 4], 1.4 * 24, 10);
    reset(made[made.length - 7], 2.6 * 24, 10);
    reset(made[made.length - 10], 4.1 * 24, 10);
    // Cut at now by `cut`: one waits on its plan, one is with Claude.
    reset(made[made.length - 1], 0.9, null);
    // In a team, one ticket was taken off Autopilot while it waited for an answer: over without a merge.
    const gone = which.people.length > 1 ? made[made.length - 13] : undefined;
    const asked = gone?.stretches.findIndex((s) => s.kind === "person" && s.turn !== "merge") ?? -1;
    if (gone && asked >= 0) {
      gone.stretches = gone.stretches.slice(0, asked + 1);
      gone.merged = null;
      gone.dropped = { at: new Date(Date.parse(gone.sentAt) + ended(gone) * HOUR).toISOString() };
      gone.stops = [];
    }
    reset(made[made.length - 2], 3.2, null);
  }
  // One ticket from before steps were recorded waited days to be merged: its plain bar is among the longest.
  const old = made.find((ticket) => !ticket.steps && (now - Date.parse(ticket.sentAt)) / DAY < 29.5);
  const wait = old?.stretches.at(-1);
  if (old && wait) {
    wait.hours = tenth(wait.hours + 3 * 24);
    old.merged = { at: new Date(Date.parse(old.sentAt) + ended(old) * HOUR).toISOString(), by: null };
  }
  return made.map((ticket) => cut(ticket, now)).sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));
}

/**
 * A run from before steps were recorded, as the record has it: Autopilot working and waiting,
 * each stretch of one or the other joined with the next of the same.
 */
function plain(stretches: readonly BallStretch[]): BallStretch[] {
  const out: BallStretch[] = [];
  for (const s of stretches) {
    const kind: BallKind = s.kind === "claude" || s.kind === "codex" ? "working" : "waiting";
    const last = out.at(-1);
    if (last && last.kind === kind) last.hours = Math.round((last.hours + s.hours) * 10) / 10;
    else out.push({ kind, from: s.from, hours: s.hours });
  }
  return out;
}

/** A ticket as it stands now: stretches after now are not there yet, and the one going on ends now. */
function cut(ticket: Made, now: number): Made {
  const sent = Date.parse(ticket.sentAt);
  const sinceSend = (now - sent) / HOUR;
  const end = ticket.stretches.reduce((most, s) => Math.max(most, s.from + s.hours), 0);
  if (end <= sinceSend) return ticket;
  const stretches = ticket.stretches
    .filter((s) => s.from < sinceSend)
    .map((s) => (s.from + s.hours > sinceSend ? { ...s, hours: Math.round((sinceSend - s.from) * 10) / 10 } : s))
    .filter((s) => s.hours > 0);
  const reached = new Set(stretches.map((s) => s.kind));
  return {
    ...ticket,
    stretches,
    merged: null,
    // What is not reached yet has not happened.
    stops: ticket.stops.filter((stop) => stop !== "limit" || reached.has("limit")),
    cost: Math.round(ticket.cost * Math.min(1, sinceSend / end) * 100) / 100,
  };
}

function ended(ticket: BallTicket): number {
  return ticket.stretches.reduce((most, s) => Math.max(most, s.from + s.hours), 0);
}
const sum = (values: readonly number[]) => Math.round(values.reduce((total, value) => total + value, 0) * 10) / 10;

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.round(value * 10) / 10;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The stage a ticket that is not merged stands in now, from its last stretch. */
function stageOf(ticket: BallTicket): FlowStage {
  if (ticket.merged !== null) return "merged";
  const pull = ticket.stretches.some((s) => s.kind === "codex" || s.kind === "checks");
  if (pull) return "pull";
  const plans = ticket.stretches.filter((s) => s.turn === "plan");
  return plans.length > 0 && ticket.stretches.at(-1)?.turn !== "plan" ? "approved" : "sent";
}

/** Hours a ticket spent in each of its stages, from its stretches. A plain bar has no stages. */
function stageHours(ticket: BallTicket): Partial<Record<FlowStage, number>> {
  if (!ticket.steps) return {};
  const lastPlan = [...ticket.stretches].reverse().find((s) => s.turn === "plan");
  const planEnd = lastPlan ? lastPlan.from + lastPlan.hours : 0;
  const firstReview = ticket.stretches.find((s) => s.kind === "codex");
  const end = ended(ticket);
  if (!firstReview) return { sent: planEnd };
  return { sent: planEnd, approved: firstReview.from - planEnd, pull: end - firstReview.from };
}

const STAGES: { stage: FlowStage; label: string }[] = [
  { stage: "open", label: "Open" },
  { stage: "ready", label: "Ready" },
  { stage: "sent", label: "Sent" },
  { stage: "approved", label: "Plan approved" },
  { stage: "pull", label: "Pull request open" },
  { stage: "merged", label: "Merged" },
];

const STOP_LABELS: Record<StopReason, string> = {
  question: "Asked a question and waited",
  limit: "Hit the plan's usage limit",
  tests: "Tests kept failing",
  conflict: "A merge conflict",
  checks: "Checks kept failing",
  person: "Stopped by a person",
  other: "Another reason",
};

const WAIT_WHY: Record<PersonTurn, string> = {
  plan: "Waiting for the plan's approval",
  question: "Waiting for an answer",
  merge: "Waiting to be merged",
  again: "Waiting to be sent again",
};

/** What the sample is asked: the contract's query, read from the address. */
export interface SampleQuery {
  period: InsightsPeriod;
  mine: boolean;
  repo: string | null;
  model: string | null;
  /** Whose page, under `mine`: the signed-in person's, or the person an admin picked. Left out: the signed-in person's. */
  as?: string;
  /** Money by person shows: an admin's page (Team, step 4). */
  money?: boolean;
  /** A row for each person: an admin's Everyone. */
  people?: boolean;
  /** Whose the page is, as the server says it. */
  shown?: InsightsShown;
}

/** Claude Code's cost of some tickets, kept apart by how it was paid: in this sample, all one way. */
function costOf(made: readonly Made[], tokens: boolean, mine: boolean, missing = 0): InsightsCost | null {
  if (mine) return null;
  const total = Math.round(sum(made.map((t) => t.cost * 100))) / 100;
  if (made.length === 0) return { subscription: null, tokens: null, missing: 0 };
  return tokens ? { subscription: null, tokens: total, missing } : { subscription: total, tokens: null, missing };
}

/** The page's answer: the tickets of the period, cut by the filters, and everything added up from them. */
export function insights(scenario: string | null, query: SampleQuery, nowMs = Date.now()): InsightsData {
  const now = Math.floor(nowMs / HOUR) * HOUR;
  const which = scenario === "solo" || scenario === "unrecorded" ? CASES.solo! : scenario === "first-week" ? CASES["first-week"]! : CASES.team!;
  const tokens = scenario === "tokens";
  // Runs that did not say what they cost: every total is then "at least".
  const missing = scenario === "unrecorded" ? 3 : 0;
  let everything = scenario === "empty" ? [] : tickets(which, now);
  // Nobody is assigned these tickets, who pressed Send was not recorded, and their creator is not in the team: they are nobody's.
  if (scenario === "unrecorded") everything = everything.map((t) => ({ ...t, sender: null }));
  // Nothing merged in the period: the old tickets, and two going now.
  if (scenario === "none-shipped") {
    const going = everything.filter((t) => t.merged === null);
    everything = [...going, ...everything.filter((t) => t.merged !== null && Date.parse(t.merged.at) < now - (query.period + 1) * DAY)];
  }
  const as = query.as ?? SELF;
  // No money by person, but for an admin.
  const noMoney = query.mine && query.money !== true;
  const fits = (ticket: Made) =>
    (!query.mine || ticket.sender === as) && (query.repo === null || ticket.repo === query.repo) && (query.model === null || ticket.model === query.model);
  const start = now - query.period * DAY;
  const before = start - query.period * DAY;
  const all = everything.filter(fits);
  // The person's own tickets, whatever the repository and model asked.
  const own = everything.filter((ticket) => ticket.sender === as);
  const mergedAt = (t: BallTicket) => (t.merged === null ? null : Date.parse(t.merged.at));
  // The period's tickets: those sent or merged in it, and those still going from before it.
  const shown = all.filter((t) => Date.parse(t.sentAt) >= start || (t.merged === null && t.dropped == null) || (t.merged !== null && mergedAt(t)! >= start) || (t.dropped != null && Date.parse(t.dropped.at) >= start));
  const shipped = all.filter((t) => t.merged !== null && mergedAt(t)! >= start);
  const shippedBefore = all.filter((t) => t.merged !== null && mergedAt(t)! >= before && mergedAt(t)! < start);
  const reviewed = shipped.filter((t) => t.stretches.some((s) => s.kind === "codex"));

  const hours = Object.fromEntries(
    BALL_KINDS.map((kind) => [kind, sum(shown.flatMap((t) => t.stretches.filter((s) => s.kind === kind).map((s) => s.hours)))]),
  ) as Record<BallKind, number>;
  // The person hours by whose turn, not recorded among them: they add up to the person total.
  const waits = new Map<string | null, number>();
  for (const s of shown.flatMap((t) => t.stretches)) if (s.kind === "person") waits.set(s.who ?? null, (waits.get(s.who ?? null) ?? 0) + s.hours);
  const byPerson = [...waits]
    .map(([who, total]) => ({ who, hours: Math.round(total * 10) / 10 }))
    .sort((a, b) => b.hours - a.hours);
  // Rounding each part to a tenth: the last part takes up the rest, so the parts add up to the total.
  if (byPerson.length > 0) {
    const rest = Math.round((hours.person - sum(byPerson.slice(1).map((p) => p.hours))) * 10) / 10;
    byPerson[0] = { ...byPerson[0]!, hours: rest };
  }

  // A dropped ticket is over: not in the flow, not sitting anywhere, waiting on nobody.
  const going = all.filter((t) => t.merged === null && t.dropped == null);
  const inStage = (stage: FlowStage) => going.filter((t) => stageOf(t) === stage).length;
  const stageMedian = (stage: FlowStage) => median(shipped.map((t) => stageHours(t)[stage]).filter((v): v is number => v !== undefined));
  // Open and Ready are Home's count of the team's board, from the newest daily line that has it:
  // the same for every filter and on a person's page, which says so. `not-counted`: no line has
  // them; `old-count`: the newest is three days old.
  const backlog = scenario === "empty" || scenario === "first-week" ? { open: 18, ready: 6 } : { open: 41, ready: 12 };
  const counted = scenario === "not-counted" ? null : isoDay(scenario === "old-count" ? now - 3 * DAY : now);
  const cut = query.mine || query.repo !== null || query.model !== null;
  const board = (count: number): FlowBoard => (counted === null ? { count: null, day: null, cut } : { count, day: counted, cut });
  const flow: FlowStep[] = STAGES.map(({ stage, label }) => {
    const home = stage === "open" ? board(backlog.open) : stage === "ready" ? board(backlog.ready) : null;
    return {
      stage,
      label,
      now: home ? (home.count ?? 0) : stage === "merged" ? shipped.length : inStage(stage),
      medianHours: home || stage === "merged" ? null : stageMedian(stage),
      ...(home ? { board: home } : {}),
    };
  });

  const stuck: Stuck[] = going
    .map((t): Stuck | null => {
      const last = t.stretches.at(-1);
      const hoursIn = last ? last.hours : 0;
      if (hoursIn < 24) return null;
      return {
        key: t.key,
        title: t.title,
        stage: stageOf(t),
        days: Math.round((hoursIn / 24) * 10) / 10,
        who: last?.who ?? null,
        why: last?.turn ? WAIT_WHY[last.turn] : "Autopilot is working",
      };
    })
    .filter((s): s is Stuck => s !== null)
    .sort((a, b) => b.days - a.days);
  if (scenario !== "empty" && scenario !== "first-week" && query.repo !== "example-org/mobile" && !query.mine && query.model === null) {
    stuck.push({ key: "ENG-1391", title: "Show offline state on the inbox", stage: "ready", days: 19, who: null, why: "Ready, not sent" });
  }

  const weeks: QualityWeek[] = [];
  const first = all.length === 0 ? null : Math.min(...all.map((t) => Date.parse(t.sentAt)));
  // Weeks from Monday, as the server makes them: the first starts with the period and the last
  // ends today, each with the days it covers. Weeks before the first Send are not weeks of
  // Autopilot: they are left out.
  const monday = Math.floor(start / DAY) * DAY - ((new Date(start).getUTCDay() + 6) % 7) * DAY;
  for (let weekStart = monday; weekStart <= now; weekStart += 7 * DAY) {
    if (first !== null && weekStart + 7 * DAY <= first) continue;
    const inWeek = reviewed.filter((t) => mergedAt(t)! >= weekStart && mergedAt(t)! < weekStart + 7 * DAY);
    weeks.push({
      week: isoDay(weekStart),
      from: isoDay(Math.max(weekStart, start)),
      to: isoDay(Math.min(weekStart + 6 * DAY, now)),
      reviewed: inWeek.length,
      firstTime: inWeek.filter((t) => t.rounds === 0).length,
    });
  }
  const rounds: [number, number, number, number] = [0, 0, 0, 0];
  for (const t of reviewed) rounds[Math.min(3, t.rounds) as 0 | 1 | 2 | 3]++;
  const stops: StopRow[] = (Object.keys(STOP_LABELS) as StopReason[])
    .map((reason) => {
      const hit = shown.filter((t) => t.stops.includes(reason));
      return { reason, label: STOP_LABELS[reason], count: hit.length, tickets: hit.map((t) => t.key) };
    })
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  const failedChecks = shown.filter((t) => t.checksFailed && t.stretches.filter((s) => s.kind === "checks").length > 0);

  const models: ModelRow[] = MODELS.map(({ model, effort }) => {
    const runs = shown.filter((t) => t.model === model);
    const done = shipped.filter((t) => t.model === model);
    const looked = done.filter((t) => t.stretches.some((s) => s.kind === "codex"));
    return {
      model,
      effort,
      runs: runs.length,
      shipped: done.length,
      cost: costOf(runs, tokens, noMoney, missing),
      firstTime: looked.filter((t) => t.rounds === 0).length,
      reviewed: looked.length,
      // Claude's own work is told apart only where steps were recorded.
      workHours: median(done.filter((t) => t.steps).map((t) => sum(t.stretches.filter((s) => s.kind === "claude").map((s) => s.hours)))),
    };
  }).filter((row) => row.runs > 0);

  const repoCost = REPOS.map((repo) => ({
    repo,
    shipped: shipped.filter((t) => t.repo === repo).length,
    cost: costOf(
      shown.filter((t) => t.repo === repo),
      tokens,
      query.mine,
      missing,
    ),
  })).filter((row) => row.shipped > 0 || shown.some((t) => t.repo === row.repo));

  // The usage limit's waits, by the hour of the day they fell in, and the most runs at once.
  const limitByHour = Array.from({ length: 24 }, () => 0);
  const busy = new Map<number, number>();
  for (const t of shown) {
    const sent = Date.parse(t.sentAt);
    for (const s of t.stretches) {
      if (s.kind === "limit") {
        for (let h = Math.floor(s.from); h < s.from + s.hours; h++) {
          const part = Math.min(h + 1, s.from + s.hours) - Math.max(h, s.from);
          limitByHour[new Date(sent + h * HOUR).getUTCHours()]! += part;
        }
      } else if (s.kind === "claude" || s.kind === "codex" || s.kind === "checks" || s.kind === "working") {
        const firstHour = Math.floor((sent + s.from * HOUR) / HOUR);
        const lastHour = Math.floor((sent + (s.from + s.hours) * HOUR) / HOUR);
        for (let h = firstHour; h <= lastHour; h++) busy.set(h, (busy.get(h) ?? 0) + 1);
      }
    }
  }
  const limitHours = Math.round(sum(limitByHour) * 10) / 10;

  // The person's own row: the signed-in person's, or the person an admin picked.
  const theirs = shown.flatMap((t) => t.stretches.filter((s) => s.who === as && t.merged !== null).map((s) => s.hours));
  const you: PersonRow = {
    login: as,
    sent: shown.filter((t) => t.sender === as).length,
    approved: shown.filter((t) => t.stretches.some((s) => s.who === as && s.turn === "plan" && t.stretches.at(-1) !== s)).length,
    merged: shipped.filter((t) => t.merged?.by === as).length,
    waitHours: median(theirs),
    waitingNow: going.filter((t) => t.stretches.at(-1)?.who === as).map((t) => t.key),
  };
  // An admin's Everyone: a row for each person with tickets in the period, by login, by the one
  // rule; then the tickets that are nobody's, so the rows add up to Everyone.
  const rowOf = (owned: (t: Made) => boolean) => {
    const theirs = shown.filter(owned);
    const done = shipped.filter(owned);
    return { shipped: done.length, runs: sum(theirs.map((t) => 1 + t.rounds)), medianHours: median(done.map(ended)), cost: costOf(theirs, tokens, false, 0) };
  };
  const nobody = rowOf((t) => t.sender === null);
  const people: PeopleRow[] | undefined = query.people
    ? [
        ...which.people
          .map((login) => ({ login, name: sampleNameOf(sampleIdOf(login) ?? 0), ...(sampleIdOf(login) !== null ? { id: sampleIdOf(login)! } : {}), ...rowOf((t) => t.sender === login) }))
          .filter((row) => row.runs > 0 || row.shipped > 0)
          .sort((a, b) => a.login.localeCompare(b.login)),
        ...(nobody.runs > 0 || nobody.shipped > 0 ? [{ login: "", name: NOBODY_WORDS, nobody: true as const, ...nobody }] : []),
      ]
    : undefined;
  const known = shipped.filter((t) => t.sender !== null && t.merged?.by != null);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    period: query.period,
    from: isoDay(start),
    to: isoDay(now),
    firstSendAt: first === null ? null : new Date(first).toISOString(),
    // A person's page speaks of their own tickets alone: whether they have any, and the choices.
    senders: query.mine ? (own.length > 0 ? 1 : 0) : scenario === "empty" || scenario === "unrecorded" ? 0 : which.people.length,
    repos: query.mine ? REPOS.filter((repo) => own.some((t) => t.repo === repo)) : [...REPOS],
    modelNames: MODELS.map((m) => m.model).filter((model) => !query.mine || own.some((t) => t.model === model)),
    headline: {
      shipped: shipped.length,
      shippedBefore: shippedBefore.length,
      medianHours: median(shipped.map(ended)),
      medianHoursBefore: median(shippedBefore.map(ended)),
      handsOff: shipped.filter((t) => !t.asked && !t.sentBack).length,
      firstTime: reviewed.filter((t) => t.rounds === 0).length,
      reviewed: reviewed.length,
      cost: costOf(shown, tokens, noMoney, missing),
    },
    tickets: shown.map(
      ({ key, title, repo, sender, merged, dropped, sentAt, model, steps, stretches }): BallTicket => ({
        key,
        title,
        repo,
        sender,
        merged,
        dropped: dropped ?? null,
        sentAt,
        model,
        steps,
        stretches,
      }),
    ),
    totals: { hours, byPerson },
    flow,
    stuck: stuck.slice(0, 6),
    quality: {
      weeks,
      rounds,
      testsCaught: shown.reduce((total, t) => total + t.testsCaught, 0),
      checksFailed: failedChecks.length + (failedChecks.length > 2 ? 1 : 0),
      checksFixed: failedChecks.length,
      stops,
    },
    models,
    repoCost,
    limit: {
      hours: tokens ? 0 : limitHours,
      peakHourUtc: tokens || limitHours === 0 ? null : limitByHour.indexOf(Math.max(...limitByHour)),
      // Kept live from the day records began: a period reaching back 90 days does not know it.
      // Everyone's work: Everyone's alone.
      busiest: query.period === 90 || query.mine ? null : Math.max(0, ...busy.values()),
    },
    you: you.sent + you.approved + you.merged === 0 && you.waitingNow.length === 0 ? null : you,
    mergedByOther: { other: known.filter((t) => t.merged!.by !== t.sender).length, of: known.length },
    // Plans Autopilot approved by itself, by Settings, Runs' switch: their own count, nobody's approval.
    autoApproved: tokens ? 0 : Math.max(1, Math.round(query.period / 15)),
    // Tickets Autopilot merged by itself, by Settings, Runs' "Merge automatically": their own count, nobody's merge.
    autoMerged: tokens ? 0 : Math.max(1, Math.round(query.period / 30)),
    ...(query.shown ? { shown: query.shown } : {}),
    ...(people ? { people } : {}),
  };
}

/** The runs of the tickets a person sent in the last seven days, as Settings, Team counts them. */
export function sampleRunsWeek(login: string, nowMs = Date.now()): number {
  const now = Math.floor(nowMs / HOUR) * HOUR;
  return sum(
    tickets(CASES.team!, now)
      .filter((t) => t.sender === login && Date.parse(t.sentAt) >= now - 7 * DAY)
      .map((t) => 1 + t.rounds),
  );
}

/** The query, and whose page it is, as the server cuts it (apps/api/src/insights-page.ts). */
function queryOf(search: URLSearchParams, scenario: string | null): SampleQuery {
  const days = Number(search.get("period"));
  const base = { period: isInsightsPeriod(days) ? days : 30, repo: search.get("repo") || null, model: search.get("model") || null };
  const admin = sampleRole(scenario) === "admin";
  const me = sampleSignedInAs(scenario);
  const view = search.get(VIEW_PARAM);
  if (admin && view === EVERYONE_VIEW) return { ...base, mine: false, money: true, people: true, shown: { view: "everyone", canSwitch: true, login: null } };
  const picked = admin ? personInView(view) : null;
  const other = picked === null ? null : sampleLoginOf(picked);
  // Someone not in the team: said so, never the admin's own page in its place.
  if (picked !== null && other === null) return { ...base, mine: true, as: "", money: true, shown: { view: "person", canSwitch: true, login: null, notInTeam: true } };
  const as = other !== null && other !== me ? other : me;
  // The one-person cases: an admin's own page reads as one person's.
  const alone = admin && as === me && (scenario === "solo" || scenario === "unrecorded" || scenario === "first-week");
  return { ...base, mine: true, as, money: admin, shown: { view: as === me ? "mine" : "person", canSwitch: admin, login: as, ...(alone ? { alone: true as const } : {}) } };
}

/** Calls answered in the `stale` case: the first one is, every later one fails. */
let staleCalls = 0;

async function answer({ query, scenario }: SampleCall): Promise<SampleAnswer> {
  if (scenario === "error" || (scenario === "stale" && staleCalls++ > 0)) return { status: 502, body: { error: "The sample says the request failed." } };
  if (scenario === "slow") await new Promise((resolve) => setTimeout(resolve, 2_500));
  return { status: 200, body: insights(scenario, queryOf(query, scenario)) };
}

export const INSIGHTS_SAMPLES: readonly SampleRoute[] = [{ method: "GET", path: "/api/insights", answer }];
