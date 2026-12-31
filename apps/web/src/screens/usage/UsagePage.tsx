import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  READ_PLAN_PATH,
  USAGE_COMPANIES,
  USAGE_PERIODS,
  USAGE_STEPS,
  USAGE_STEP_NAMES,
  costExact,
  costWords,
  isUsagePeriod,
  limitWindowPhrase,
  readReadPlanAnswer,
  readUsageView,
  shareWords,
  shownWindows,
  tokenExact,
  tokenTotal,
  tokenWords,
  SHIPPED_MODELS,
  usageEffortWords,
  wantsFreshRead,
  type AgentSignIn,
  type AgentUse,
  type ChargedDay,
  type ChargedModel,
  type ChargedMonth,
  type CodexCharged,
  type ModelsFrame,
  type DayUse,
  type MonthUse,
  type PageCut,
  type PageModel,
  type PageWeek,
  type PlanLimitView,
  type ReadPlanAnswer,
  type RunUse,
  type ShownWindow,
  type SignInKind,
  type UsageCompany,
  type UsagePage as Page,
  type UsagePeriod,
  type UsageStep,
  type UsageView,
  type PlanRow,
  type PlanWindow,
  type UsageShown,
} from "@autopilot/core/screens";
import { SAMPLE_DATA, apiGet, apiPost } from "../../api/client";
import { useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { ageText } from "../../components/DataAge";
import { RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { PillSelect } from "../../components/PillSelect";
import { plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { usageModelNameIn, useModels } from "../../lib/models";
import { Link, pathTo, type Params } from "../../lib/router";
import { PATHS } from "../../routes";
import { whenWords } from "../runners/PlanLimitCard";
import { Columns, Meterline, SplitBar, Swatch, niceScale } from "../../components/Charts";
import { dayText, hourText, hoursText, localWaitHours, pct, pctTogether, whenText } from "./format";
import { DayParts, PART_NAMES, WeekChart } from "./usage-charts";
import { ViewSwitch, useTicketsView, withView, type Shown } from "../mine";
import { PeopleCard, PersonCard } from "./PeopleUse";
import "./usage.css";

/**
 * Usage: what each agent used, as it signs in (core's usage-view.ts). Claude Code first, then
 * Codex, each a section that starts with how it signs in, as seen in a run or as saved in Settings:
 * never from a constant. Claude Code on a plan shows the plan now (each window the reading has,
 * like /usage, and how old the reading is), this week, what used it and the waits; then its use by
 * run, day and month at API prices, never called a charge. An agent on an API key shows its cost
 * at list prices instead; Codex on a key shows what OpenAI charged, from its billing, once an OpenAI
 * admin key is saved in Settings (core's openai-billing.ts), and its estimate until then. The two
 * companies' costs are never added. When the plan's newest reading
 * is older than FRESH_READING_MS, the page asks once, as it opens, for a fresh read. No card waits
 * on a future run: each says what is known and from when. Nothing here caps, blocks or warns, and
 * nobody is ranked by cost.
 */

const REFRESH_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const PERIOD_NAMES: Record<UsagePeriod, string> = { 7: "Last 7 days", 30: "Last 30 days", 70: "Last 10 weeks" };

const isView = (body: unknown): body is UsageView => readUsageView(body) !== null;
const isReadAnswer = (body: unknown): body is ReadPlanAnswer => readReadPlanAnswer(body) !== null;

/** The page's read: the period, and whose (Team, step 4: Me, Everyone or one person, an admin's pick). */
export const usagePath = (days: UsagePeriod, shown: Shown = null) => withView(`/api/usage?days=${days}`, shown);

/** "13 Dec". */
const dateWords = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Asks the control function to read the plan of whoever the page shows now: by itself, so the screens are not told to read again (the change stamp does). */
export const askFreshRead = (shown: Shown = null): Promise<ReadPlanAnswer> => apiPost(withView(READ_PLAN_PATH, shown), {}, isReadAnswer, {}, undefined, true);

/**
 * As the page opens, asks once for a fresh read of the plan when its newest reading is older than
 * FRESH_READING_MS (core's wantsFreshRead): on the first answer only, never on the page's polls,
 * and never on sample data.
 */
export function useFreshRead(
  view: UsageView | null,
  { sample = SAMPLE_DATA, post = askFreshRead, clock = Date.now }: { sample?: boolean; post?: () => Promise<unknown>; clock?: () => number } = {},
  shown: Shown = null,
): void {
  const decided = useRef(false);
  const ask = useRef({ sample, post, clock, shown });
  ask.current = { sample, post, clock, shown };
  // A new pick in the dropdown is a page of its own: it may ask once too.
  useEffect(() => {
    decided.current = false;
  }, [shown]);
  useEffect(() => {
    if (decided.current || view === null) return;
    decided.current = true;
    const { sample: offline, post: send, clock: now, shown: whose } = ask.current;
    if (offline || !wantsFreshRead(view, now())) return;
    // A failure to start is kept by the control function, and the card says it with the next read.
    (send as (shown: Shown) => Promise<unknown>)(whose).catch(() => undefined);
  }, [view]);
}

/** Usage, as the router shows it. */
export function UsagePage(_props: { params: Params }) {
  const [days, setDays] = useState<UsagePeriod>(30);
  const whose = useTicketsView();
  const path = usagePath(days, whose.shown);
  const usage = useResource(path, async (signal) => readUsageView(await apiGet(path, isView, signal))!, { refreshMs: REFRESH_MS });
  const now = useNow();
  // An answer for another pick is not this one's: the page waits for its own.
  const view = usage.data !== null && sameShown(usage.data.shown, whose.shown) ? usage.data : null;
  useFreshRead(view, {}, whose.shown);
  return (
    <div className="use-page">
      <PageHeader title="Usage" meta={<p className="caption">What Claude Code and Codex used, each as it signs in. The two companies' costs are never added.</p>}>
        <ViewSwitch word={usage.data?.shown} shown={whose.shown} onChange={whose.set} />
        <PillSelect
          label="Period"
          value={String(days)}
          options={USAGE_PERIODS.map((one) => ({ value: String(one), label: PERIOD_NAMES[one] }))}
          onChange={(value) => {
            const n = Number(value);
            if (isUsagePeriod(n)) setDays(n);
          }}
        />
      </PageHeader>
      {view === null ? (
        usage.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={usage.reload}>
                Try again
              </Button>
            }
          >
            {usage.error}
          </Notice>
        ) : (
          <p className="caption">Reading what runs used…</p>
        )
      ) : view.shown?.notInTeam ? (
        <Notice>This person is not in the team, so there is nothing of theirs to show. Pick someone in the list.</Notice>
      ) : view.page === null ? (
        <Notice
          action={
            <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={usage.reload}>
              Try again
            </Button>
          }
        >
          What runs used could not be read. It shows again with the page's next read.
        </Notice>
      ) : (
        <UsageBody view={{ ...view, page: view.page }} now={now} pick={whose.set} />
      )}
    </div>
  );
}

/** Whether an answer is for what the dropdown picks now. A server from before teams says nothing: its one page. */
function sameShown(shown: UsageShown | undefined, picked: Shown): boolean {
  if (shown === undefined || !shown.canSwitch) return true;
  if (picked === "everyone") return shown.view === "everyone";
  if (picked === null) return shown.view === "mine";
  return shown.view === "person" && String(shown.person?.id) === picked;
}

/** The page, once read: Claude Code, then Codex. */
export function UsageBody({ view, now, pick = () => undefined }: { view: UsageView & { page: Page }; now: number; pick?: (shown: Shown) => void }) {
  const { page, limit, shown, people } = view;
  return (
    <div className="use">
      {view.signIn.map((signIn) => {
        const use = page.agents.find((one) => one.company === signIn.company)!;
        return signIn.company === "anthropic" ? (
          shown?.view === "everyone" ? (
            <EveryoneSection key={signIn.company} rows={shown.plans ?? []} page={page} use={use} now={now} people={people} pick={pick} />
          ) : (
            <ClaudeSection key={signIn.company} signIn={signIn} limit={limit} page={page} use={use} now={now} shown={shown} people={people} />
          )
        ) : (
          <AgentSection key={signIn.company} signIn={signIn} page={page} use={use} charged={view.charged} now={now} shown={shown} />
        );
      })}
    </div>
  );
}

// Per plan (Team, step 4).

/** Whose page it is, in a sentence's subject: "You", or the person's login. */
const whoseWords = (shown: UsageShown | undefined) => (shown?.view === "person" && shown.person ? shown.person.login : null);

/** A plan's name in a row: the shared token's, or the person's. */
const planName = (row: PlanRow) => (row.plan === "shared" ? "Shared token" : (row.name ?? row.login ?? "Someone"));

/** A window's share in a row: "40%", "Reset", or "—" when the reading did not give it. */
function windowText(w: PlanWindow | null): string {
  if (w === null || w.share === null) return "—";
  return w.resetSince ? "Reset" : shareWords(w.share);
}

/**
 * An admin's Everyone: one row per plan, the shared token's first, in place of one plan's cards,
 * then the team's use added up, and the waits. Nobody is ranked: the people by login.
 */
function EveryoneSection({
  rows,
  page,
  use,
  now,
  people,
  pick,
}: {
  rows: readonly PlanRow[];
  page: Page;
  use: AgentUse;
  now: number;
  people?: UsageView["people"];
  pick: (shown: Shown) => void;
}) {
  const kinds = new Set(rows.map((row) => row.kind).filter((kind) => kind !== null));
  // Use is at API prices on a plan, at list prices on a key: one word for the totals only when every plan says the same.
  const kind: SignInKind | null = kinds.size === 1 ? ([...kinds][0] ?? null) : null;
  const { tool, name } = USAGE_COMPANIES.anthropic;
  return (
    <section className="use-agent" aria-label={tool}>
      <header className="use-agent__head">
        <h2 className="use-agent__name">
          {tool} <span className="caption">· {name}</span>
        </h2>
        <p className="use-agent__how">{`Everyone · ${plural(rows.length, "plan")}: each person's own, and the shared token in Settings.`}</p>
      </header>
      <Card level={3} title="Plans" end={<span className="caption">Each plan now, and its runs in this period</span>}>
        <PlanTable rows={rows} now={now} />
      </Card>
      {people !== undefined && <PeopleCard people={people} pick={pick} />}
      <UseCard kind={kind} use={use} page={page} now={now} />
      {kinds.has("subscription") && <Waits page={page} now={now} />}
    </section>
  );
}

function PlanTable({ rows, now }: { rows: readonly PlanRow[]; now: number }) {
  if (rows.length === 0) return <p className="caption">No plan has been used yet.</p>;
  return (
    <div className="use-table-box">
      <table className="use-table use-table--plans">
        <thead>
          <tr>
            <th scope="col">Plan</th>
            <th scope="col">Signs in</th>
            <th scope="col">Session</th>
            <th scope="col">Week</th>
            <th scope="col">Week resets</th>
            <th scope="col">Runs</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const plan = row.kind !== "api_key";
            return (
              <tr key={String(row.plan)}>
                <th scope="row">
                  {planName(row)}
                  {row.plan !== "shared" && row.name && row.login && <span className="caption"> · {row.login}</span>}
                </th>
                <td data-label="Signs in">{row.kind === "subscription" ? "Claude plan" : row.kind === "api_key" ? "API key" : "Not known"}</td>
                <td data-label="Session">{plan ? windowText(row.session) : "—"}</td>
                <td data-label="Week">{plan ? windowText(row.week) : "—"}</td>
                <td data-label="Week resets">{plan && row.week?.resetsAt != null && !row.week.resetSince ? whenWords(row.week.resetsAt, now) : "—"}</td>
                <td data-label="Runs">{row.runs}</td>
                <td data-label={row.kind === "api_key" ? "At list prices" : "At API prices"}>{costText("anthropic", row)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A person with no plan to show: no token of their own, and the shared one is not theirs. */
function NoPlan({ shown }: { shown: UsageShown | undefined }) {
  const who = whoseWords(shown);
  return (
    <Card level={3} title="The plan now">
      <p className="caption">
        {who === null ? (
          <>
            You have no Claude token of your own, so there is no plan to read. <Link className="text-link" href={`${PATHS.settings}?tab=account`}>Add your Claude token</Link> in Settings.
          </>
        ) : (
          `${who} has no Claude token of their own, and the shared token is not theirs, so there is no plan of theirs to read.`
        )}
      </p>
    </Card>
  );
}

// Each agent: who it is, and how it signs in.

/** "On a subscription (a Claude plan) · seen in a run today at 7:41 PM", "On an API key · as saved in Settings". */
export function signInWords(signIn: AgentSignIn, now: number): string {
  if (signIn.kind === null) return "How it signs in is not known: no run has shown it, and none is saved in Settings.";
  const kind = signIn.kind === "subscription" ? `On a subscription (a ${signIn.company === "anthropic" ? "Claude" : "ChatGPT"} plan)` : "On an API key";
  const how = signIn.how === "seen" && signIn.at !== null ? `seen in a run ${whenWords(signIn.at, now)}` : "as saved in Settings";
  return `${kind} · ${how}`;
}

function AgentHead({ signIn, now, whose }: { signIn: AgentSignIn; now: number; whose?: UsageShown | undefined }) {
  const { name, tool } = USAGE_COMPANIES[signIn.company];
  // Whose plan, on a team's page (Team, step 4): their own, or the shared token in Settings.
  const plan = whose?.plan;
  const owner = whoseWords(whose);
  const of = plan?.whose === "person" ? (owner === null ? "Your own Claude plan · " : `${owner}'s own Claude plan · `) : plan?.whose === "shared" ? "The shared token in Settings · " : "";
  return (
    <header className="use-agent__head">
      <h2 className="use-agent__name">
        {tool} <span className="caption">· {name}</span>
      </h2>
      <p className="use-agent__how">{plan?.whose === "none" ? (owner === null ? "No Claude token of your own" : "No Claude token of their own") : `${of}${signInWords(signIn, now)}`}</p>
    </header>
  );
}

/** The first day of the period, YYYY-MM-DD. */
const periodStart = (page: Page, now: number) => new Date(now - (page.days - 1) * DAY_MS).toISOString().slice(0, 10);

/**
 * The one line on what is not known: what ran before an agent's use was recorded, or the day its
 * use is known from. Null when the period lies wholly after it.
 */
export function knownWords(use: AgentUse, page: Page, now: number): string | null {
  const { tool } = USAGE_COMPANIES[use.company];
  const start = periodStart(page, now);
  const { unrecorded } = use;
  if (unrecorded !== null && unrecorded.before > start) {
    const ran =
      use.company === "openai" && unrecorded.calls > 0
        ? `It reviewed ${plural(unrecorded.calls, "time")} before that`
        : `${plural(unrecorded.runs, "run")} used it before that`;
    return `${tool}'s use is recorded from ${dateWords(unrecorded.before)}. ${ran}, and those tokens were never kept.`;
  }
  if (use.knownFrom !== null && use.knownFrom > start) return `${tool}'s use is known from ${dateWords(use.knownFrom)}.`;
  return null;
}

function ClaudeSection({
  signIn,
  limit,
  page,
  use,
  now,
  shown,
  people,
}: {
  signIn: AgentSignIn;
  limit: PlanLimitView;
  page: Page;
  use: AgentUse;
  now: number;
  shown?: UsageShown | undefined;
  people?: UsageView["people"];
}) {
  const none = shown?.plan?.whose === "none";
  // A plan's cards when Claude Code is on one, or when how it signs in is not known and the plan was read.
  const plan = !none && (signIn.kind === "subscription" || (signIn.kind === null && limit.reading !== null));
  return (
    <section className="use-agent" aria-label={USAGE_COMPANIES.anthropic.tool}>
      <AgentHead signIn={signIn} now={now} whose={shown} />
      {none && <NoPlan shown={shown} />}
      {plan && <PlanNow limit={limit} week={page.week} now={now} />}
      {people !== undefined && <PersonCard people={people} login={whoseWords(shown)} now={now} />}
      {plan && <UsedBy page={page} now={now} />}
      <UseCard kind={signIn.kind} use={use} page={page} now={now} />
      {plan && <Waits page={page} now={now} />}
    </section>
  );
}

function AgentSection({ signIn, page, use, charged, now, shown }: { signIn: AgentSignIn; page: Page; use: AgentUse; charged: CodexCharged | null; now: number; shown?: UsageShown | undefined }) {
  // What OpenAI charged is Codex's on a key: a ChatGPT plan is not charged by the token.
  const billed = signIn.company === "openai" && signIn.kind !== "subscription" ? charged : null;
  return (
    <section className="use-agent" aria-label={USAGE_COMPANIES[signIn.company].tool}>
      <AgentHead signIn={signIn} now={now} />
      {signIn.company === "openai" && shown?.codex === "own" && (
        <p className="caption">{`Codex is one key for the team: this is ${whoseWords(shown) === null ? "your" : `${whoseWords(shown)}'s`} runs' share of it.`}</p>
      )}
      {billed?.state === "read" ? (
        <ChargedCard charged={billed} use={use} page={page} now={now} />
      ) : (
        <UseCard kind={signIn.kind} use={use} page={page} now={now} billing={billed === null ? null : <BillingLine charged={billed} />} />
      )}
    </section>
  );
}

// The plan now.

/** "7:41 PM" today, "yesterday at 10:10 PM", "Tuesday 9 AM". */
const clockWords = (ms: number, now: number) => whenWords(ms, now).replace(/^today at /, "");

/**
 * Under the plan's rows: as of when and from where ("Read 2 min ago", "As of 7:41 PM, during
 * ENG-204's run"), and a window that reset since ("the weekly window reset today at 9 AM and has
 * not been read since").
 */
export function asOfWords(limit: PlanLimitView, now: number): string | null {
  const { reading, from } = limit;
  if (reading === null) return null;
  const age = ageText(now - reading.at);
  const at = clockWords(reading.at, now);
  const base =
    from?.kind === "read"
      ? `Read ${age === "just now" ? age : `${age} ago`}`
      : from?.kind === "run"
        ? `As of ${at}, during ${from.ticket === null ? "a task" : `${from.ticket}'s run`}`
        : from?.kind === "fill"
          ? `As of ${at}, from a past run's record`
          : `As of ${at}`;
  const reset = shownWindows(reading, now).find((one) => one.resetSince);
  const since = reset === undefined || reset.resetsAt === null ? "" : `; the ${limitWindowPhrase(reset.name)} window reset ${whenWords(reset.resetsAt, now)} and has not been read since`;
  return `${base}${since}.`;
}

/** One window of the plan, as /usage shows it: its name, a bar, the share used, when it resets. */
function WindowRow({ window: w, now }: { window: ShownWindow; now: number }) {
  const shown = w.resetSince || w.share === null ? 0 : Math.max(0, Math.min(1, w.share));
  const value = w.resetSince ? "Reset" : w.share === null ? "Share not given" : `${shareWords(w.share)} used`;
  const reset = w.resetsAt === null ? "Its reset time was not given" : w.resetSince ? `Reset ${whenWords(w.resetsAt, now)}, not read since` : `Resets ${whenWords(w.resetsAt, now)}`;
  return (
    <li className="use-window">
      <div className="use-window__head">
        <span className="use-window__name">{w.label}</span>
        <strong className="use-window__value">{value}</strong>
      </div>
      <span className="use-window__track" role="meter" aria-label={`${w.label} limit`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(shown * 100)}>
        <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          <rect className="use-window__rail" x={0} y={0} width={100} height={8} rx={4} ry={4} />
          {shown > 0 && <rect className="use-window__fill" x={0} y={0} width={Math.max(2, shown * 100)} height={8} rx={4} ry={4} />}
        </svg>
      </span>
      <span className="caption">{reset}</span>
    </li>
  );
}

/** The fresh read's line: under way, or failed and why, in the answer's own words. */
function FreshLine({ limit }: { limit: PlanLimitView }) {
  const { fresh, reading } = limit;
  if (fresh.state === "reading") return <p className="use-fresh" role="status">Reading the plan now…</p>;
  if (fresh.state === "failed" && (reading === null || fresh.at === null || fresh.at >= reading.at)) {
    return <p className="use-fresh">{`A fresh read of the plan failed. ${fresh.failed ?? "The plan could not be read."}`}</p>;
  }
  return null;
}

/** The plan now: its windows as the newest reading has them, and the fresh read. */
export function PlanRows({ limit, now }: { limit: PlanLimitView; now: number }) {
  if (!limit.read) return <p className="caption">The plan's status could not be read. It shows again with the page's next read.</p>;
  const { reading } = limit;
  if (reading === null) {
    return (
      <div className="use-plan">
        {limit.fresh.state !== "reading" && limit.fresh.state !== "failed" && <p className="caption">The plan has not been read.</p>}
        <FreshLine limit={limit} />
      </div>
    );
  }
  const windows = shownWindows(reading, now);
  return (
    <div className="use-plan">
      {windows.length === 0 ? (
        <p className="caption">The newest reading named no window of the plan.</p>
      ) : (
        <ul className="use-windows">
          {windows.map((one) => (
            <WindowRow key={one.name} window={one} now={now} />
          ))}
        </ul>
      )}
      <p className="caption">{asOfWords(limit, now)}</p>
      <FreshLine limit={limit} />
    </div>
  );
}

const stampText = (ms: number) => {
  const at = new Date(ms);
  // Kept on one line: the range breaks only at "to".
  return `${at.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${at.toLocaleTimeString("en-US", { hour: "numeric" })}`.replace(/\s/g, "\u00a0");
};

function PlanNow({ limit, week, now }: { limit: PlanLimitView; week: PageWeek | null; now: number }) {
  return (
    <Card level={3} title="The plan now" end={<span className="caption">The whole plan, whatever the period</span>}>
      <div className="use-limit">
        <div className="use-limit__meters">
          <PlanRows limit={limit} now={now} />
          <p className="caption">A run that reaches a limit waits and carries on by itself at the reset. Use outside Autopilot moves the plan too.</p>
        </div>
        <div className="use-limit__trace">
          <h4 className="use-sub">
            This week
            {week !== null && (
              <span className="caption">
                {" "}
                · {week.renewedAt !== null ? "from the renewal, " : ""}
                {stampText(week.renewedAt ?? week.startsAt)} to {stampText(week.resetsAt)}
              </span>
            )}
          </h4>
          {week === null ? (
            <p className="caption">{limit.reading === null ? "The weekly window has not been read." : "The weekly window has not been read since it reset."}</p>
          ) : (
            <>
              {week.renewedAt !== null && <p className="caption">{renewedWeekWords(week.renewedAt, now)}</p>}
              <p className="use-compare">{weekSentence(week, now)}</p>
              <WeekChart week={week} now={now} pace={paceKnown(week, now)} label={`The weekly limit through this week: ${pct(week.latest?.share ?? 0)} used so far. ${weekSentence(week, now)}`} />
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

/** The pace is said only from a reading younger than this: an older one says where the week stood, not where it heads. */
export const PACE_READING_MS = 60 * 60_000;

/** Whether this week's newest reading is recent enough to say a pace from. */
export const paceKnown = (week: PageWeek, now: number): boolean => week.latest !== null && now - week.latest.at < PACE_READING_MS;

/** "The plan's allowance was renewed today at 3 PM, before its weekly reset: this line starts there." */
export const renewedWeekWords = (at: number, now: number): string =>
  `The plan's allowance was renewed ${whenWords(at, now)}, before its weekly reset: this line starts there.`;

/** The sentence over this week's line: the pace from a recent reading, else the share and when it was read. */
export function weekSentence(week: PageWeek, now: number): string {
  const latest = week.latest;
  if (latest === null || paceKnown(week, now)) return paceSentence(week, now);
  return `${upper(pct(latest.share))} of the weekly limit was used as of ${whenWords(latest.at, now)}.`;
}

/** Where the weekly window is heading at the pace so far, as a plain sentence. */
export function paceSentence(week: PageWeek, now: number): string {
  const latest = week.latest;
  if (latest === null) return "No run has read the weekly window since it reset.";
  if (latest.share >= 1) return `The weekly limit is used up. Runs wait and carry on by themselves when it resets, ${whenText(week.resetsAt, now)}.`;
  if (week.reachesAt === null) {
    return `At this pace the week ends at about ${pct(Math.min(1, week.atReset))} of the weekly limit, so runs would not wait on it.`;
  }
  const gap = (week.resetsAt - week.reachesAt) / 3_600_000;
  return `At this pace the weekly limit is used up ${whenText(week.reachesAt, now)}, ${hoursText(gap)} before it resets. Runs that reach it then wait and carry on by themselves at the reset.`;
}

// What used it.

/** The days of the period from which the weekly window is recorded. */
function limitDayCount(page: Page, now: number): number {
  if (page.cutsSince === null) return 0;
  const first = Date.parse(new Date(page.cutsSince).toISOString().slice(0, 10));
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  return Math.max(1, Math.min(page.days, Math.floor((today - first) / DAY_MS) + 1));
}

/**
 * The parts of a week's limit the period's bar and sentence show: an average week when the period
 * holds one (with what was left), else what was used so far. Said together: an average week's
 * four add up to 100.
 */
export function weekParts(page: Page, now: number) {
  const count = limitDayCount(page, now);
  const week = count >= 7;
  const weeks = week ? count / 7 : 1;
  const { autopilot, outside, unclear } = page.limit;
  const values = [autopilot / weeks, outside / weeks, unclear / weeks];
  const used = values[0]! + values[1]! + values[2]!;
  // The whole, in the points it is said in: worked out once, said as it is, and past a week's
  // limit (the plan renewed within the week) only when it says more than 100. Then no part is
  // left, and nothing is squeezed.
  const all = Math.round(used * 100);
  const over = all > 100;
  if (week && !over) values.push(Math.max(0, 1 - used));
  const texts = pctTogether(values);
  return { count, week, values, texts, over, used, all };
}

/** The opening sentence: an average week when the period holds one, else what was used so far. */
export function splitSentence(page: Page, now: number): string {
  const { count, week, values, texts, over, all } = weekParts(page, now);
  const notApart = values[2]! > 0.0005 ? `, and ${texts[2]} was not told apart` : "";
  if (over) {
    const lead = week ? "In an average week of the period" : `In the ${plural(count, "day")} recorded`;
    return `${lead}, Autopilot's runs used ${texts[0]} of a week's limit and use outside Autopilot ${texts[1]}${notApart}: ${all}% in all, more than one week's limit, as the plan renewed its allowance before the reset.`;
  }
  if (week) {
    return `In an average week of the period, Autopilot's runs used ${texts[0]} of the weekly limit and use outside Autopilot ${texts[1]}${notApart}. ${texts[3]} was left.`;
  }
  return `In the ${plural(count, "day")} recorded, Autopilot's runs used ${texts[0]} of a week's limit and use outside Autopilot ${texts[1]}${notApart}.`;
}

/** The renewals in the period, said once: "The plan's allowance was renewed on 11 Dec, before its weekly reset, …". */
export function renewedWords(page: Page): string[] {
  if (page.renewed.length === 0) return [];
  const days = [...new Set(page.renewed.map((at) => dateWords(new Date(at).toISOString())))];
  const on = days.length === 1 ? days[0] : `${days.slice(0, -1).join(", ")} and ${days.at(-1)}`;
  return [`The plan's allowance was renewed on ${on}, before its weekly reset, so ${days.length === 1 ? "that week" : "those weeks"} used more than one week's limit.`];
}

/** What "not told apart" means now: how many runs are still going, and the runs lost. */
export function apartWords(page: Page): string[] {
  const lines = [
    "What is Autopilot's is what rose between a run's own first and last readings: use outside Autopilot at the same time is inside it and cannot be told apart.",
  ];
  lines.push(
    page.going > 0
      ? `Not told apart: rises while a run may have been going. It settles as the runs still going hand in: ${plural(page.going, "run")} ${page.going === 1 ? "is" : "are"} going now.`
      : "Not told apart: rises while a run may have been going. No run is going now, so what is left of it stays so.",
  );
  if (page.lost > 0) {
    lines.push(`${plural(page.lost, "run")} in this period stopped without handing in what ${page.lost === 1 ? "it" : "they"} used: the rises in ${page.lost === 1 ? "its" : "their"} time stay not told apart.`);
  }
  return lines;
}

/**
 * A ticket in a list: its key and title (the ticket's own text, shown as text), linked to its
 * page, the words under it, and its figure. A ticket with no title kept shows its key alone.
 */
function TicketRow({ ticket, under, amount }: { ticket: { key: string; title: string | null }; under: readonly (string | null)[]; amount: string }) {
  const words = under.filter((one): one is string => one !== null);
  return (
    <li>
      <Link className="use-tickets__ticket" href={pathTo(PATHS.feature, { key: ticket.key })} title={ticket.title ?? undefined}>
        <span className="use-tickets__key">{ticket.key}</span>
        {ticket.title !== null && <span className="use-tickets__title"> {ticket.title}</span>}
      </Link>
      {words.length > 0 && <span className="use-tickets__who caption">{words.join(" · ")}</span>}
      <strong className="use-tickets__amount">{amount}</strong>
    </li>
  );
}

const repoWords = (key: string) => (key === "" ? "No one repository (repository check)" : key.split("/").pop() ?? key);
/** A model and effort as Usage keys them ("claude-opus-5-6 max"), in words, by the frame's names. */
export function effortWords(key: string, models: ModelsFrame = SHIPPED_MODELS): string {
  const at = key.lastIndexOf(" ");
  const model = at < 0 ? key : key.slice(0, at);
  const effort = at < 0 ? null : key.slice(at + 1);
  return `${usageModelNameIn(models, "anthropic", model === "?" ? null : model)}${effort && effort !== "?" ? ` · ${usageEffortWords("anthropic", effort) ?? effort}` : ""}`;
}
export const stepWords = (key: string) => ((USAGE_STEPS as readonly string[]).includes(key) ? upper(USAGE_STEP_NAMES[key as UsageStep]) : key);

function Ranked({ rows, name }: { rows: readonly PageCut[]; name: (key: string) => string }) {
  if (rows.length === 0) return <p className="caption">None in this period.</p>;
  const most = Math.max(0.0001, ...rows.map((row) => row.share));
  return (
    <ul className="use-ranked">
      {rows.map((row) => (
        <li key={row.key} title={`${costWords(row.costUsd)} at API prices`}>
          <span className="use-ranked__name">{name(row.key)}</span>
          <Meterline value={row.share} most={most} />
          <strong>{pct(row.share)}</strong>
        </li>
      ))}
    </ul>
  );
}

/** What used it, with no weekly reading in the period: from when the weekly window is known. */
export function noWeeklyWords(page: Page): string {
  return page.cutsSince === null
    ? "No reading of the plan's weekly window in this period."
    : `The plan's weekly window is recorded from ${dateWords(page.cutsSince)}, and none was read in this period.`;
}

/** The step of runs filled in from the past: a part not told apart, not a kind of work. */
const PAST_RUN = "past_run";

/** "38% is from past runs, whose steps were not told apart." */
export function pastRunWords(rows: readonly PageCut[]): string | null {
  const past = rows.find((row) => row.key === PAST_RUN);
  if (past === undefined) return null;
  if (rows.length === 1) return "All of it is from past runs, whose steps were not told apart.";
  return `${upper(pct(past.share))} is from past runs, whose steps were not told apart.`;
}

/** By step: the steps, and past runs said apart as a part not told apart. */
function StepRanked({ rows }: { rows: readonly PageCut[] }) {
  const steps = rows.filter((row) => row.key !== PAST_RUN);
  const past = pastRunWords(rows);
  return (
    <>
      {(steps.length > 0 || past === null) && <Ranked rows={steps} name={stepWords} />}
      {past !== null && <p className="caption use-past">{past}</p>}
    </>
  );
}

function UsedBy({ page, now }: { page: Page; now: number }) {
  const models = useModels();
  const { count, values, texts, over } = weekParts(page, now);
  const { autopilot, outside, unclear } = page.limit;
  const from = new Date(now - (page.days - 1) * DAY_MS).toISOString().slice(0, 10);
  const recorded = autopilot + outside + unclear > 0;
  if (!recorded && page.tickets.length === 0 && page.repos.length === 0 && page.efforts.length === 0 && page.steps.length === 0) {
    return (
      <Card level={3} title="What used it">
        <p className="caption">{noWeeklyWords(page)}</p>
      </Card>
    );
  }
  return (
    <Card level={3} title="What used it">
      <div className="chart-split">
        <h4 className="use-sub">
          {count >= 7 ? "An average week" : "So far"} <span className="caption">· the whole plan</span>
        </h4>
        {!recorded ? (
          <p className="caption">{noWeeklyWords(page)}</p>
        ) : (
          <>
            <p className="use-compare">{splitSentence(page, now)}</p>
            {/* The whole width is a week's limit, in the first days too: the rest of the track is empty. */}
            <SplitBar
              label={splitSentence(page, now)}
              whole={1}
              mark={over ? { at: 1, text: "A week's limit" } : undefined}
              parts={(["autopilot", "outside", "unclear", "left"] as const).slice(0, values.length).map((key, i) => ({
                key,
                value: values[i]!,
                text: texts[i]!,
                name: key === "left" ? "Left" : PART_NAMES[key],
              }))}
            />
            <ul className="use-legend" aria-label="Key">
              <li>
                <Swatch kind="autopilot" />
                Autopilot's runs
              </li>
              <li>
                <Swatch kind="outside" />
                Outside Autopilot, such as a person's own Claude Code
              </li>
              <li>
                <Swatch kind="unclear" />
                Not told apart
              </li>
              {values.length > 3 && (
                <li>
                  <Swatch kind="left" />
                  Left
                </li>
              )}
              {over && (
                <li>
                  <span className="use-key" data-kind="limit" aria-hidden="true" />
                  A week's limit
                </li>
              )}
            </ul>
            <div className="use-notes">
              {renewedWords(page).map((line) => (
                <p key={line} className="caption">
                  {line}
                </p>
              ))}
              {apartWords(page).map((line) => (
                <p key={line} className="caption">
                  {line}
                </p>
              ))}
            </div>
            <h4 className="use-sub">Day by day</h4>
            <DayParts days={page.limitDays} from={from} count={page.days} label="The weekly limit, day by day: Autopilot's runs, use outside Autopilot, and what is not told apart." />
          </>
        )}
      </div>
      <div className="use-cuts">
        <div>
          <h4 className="use-sub">
            Tickets that used most <span className="caption">· of a week's limit</span>
          </h4>
          {page.tickets.length === 0 ? (
            <p className="caption">No ticket's run ended in this period.</p>
          ) : (
            <>
              <p className="caption">An estimate: each day's part used by Autopilot's runs, shared out between the tickets by what their work cost at API prices.</p>
              <ul className="use-tickets">
                {page.tickets.map((ticket) => (
                  <TicketRow
                    key={ticket.key}
                    ticket={ticket}
                    under={[ticket.repo === null ? null : repoWords(ticket.repo), `${costWords(ticket.costUsd)} at API prices`]}
                    amount={ticket.weekShare === null ? "–" : pct(ticket.weekShare)}
                  />
                ))}
              </ul>
            </>
          )}
        </div>
        <div className="use-cuts__side">
          <p className="caption">Each a share of Autopilot's use of Claude Code in the period, by what it would cost at API prices.</p>
          <div>
            <h4 className="use-sub">By repository</h4>
            <Ranked rows={page.repos} name={repoWords} />
          </div>
          <div>
            <h4 className="use-sub">By model and effort</h4>
            <Ranked rows={page.efforts} name={(key) => effortWords(key, models)} />
          </div>
          <div>
            <h4 className="use-sub">By step</h4>
            <StepRanked rows={page.steps} />
          </div>
        </div>
      </div>
    </Card>
  );
}

// Waiting on the limit.

/** "all on the five-hour window", "mostly on the weekly one". */
function windowWords(byWindow: Page["waits"]["byWindow"], total: number): string {
  const most = byWindow[0];
  if (!most || total <= 0) return "";
  const name = most.window === "" ? "a window the plan did not name" : `the ${limitWindowPhrase(most.window)} window`;
  return most.ms >= total * 0.99 ? `, all on ${name}` : `, mostly on ${name}`;
}

function Waits({ page, now }: { page: Page; now: number }) {
  const { waits } = page;
  if (waits.ms === 0) {
    return (
      <Card level={3} title="Waiting on the limit" end={<span className="caption">Runs wait and carry on by themselves at the reset</span>}>
        <p className="caption">No run waited on the limit in this period.</p>
      </Card>
    );
  }
  const hours = localWaitHours(waits, now).map((ms) => ms / 3_600_000);
  const peak = hours.indexOf(Math.max(...hours));
  const from = now - (page.days - 1) * DAY_MS;
  const days = Array.from({ length: page.days }, (_, i) => new Date(from + i * DAY_MS).toISOString().slice(0, 10));
  const byDay = days.map((day) => (waits.byDay.find((one) => one.day === day)?.ms ?? 0) / 3_600_000);
  const dayScale = niceScale(Math.max(1, ...byDay), [1, 2, 5, 10, 20]);
  const hourScale = niceScale(Math.max(1, ...hours), [1, 2, 5, 10, 20]);
  const ticks = (s: { top: number; step: number }) => Array.from({ length: Math.round(s.top / s.step) + 1 }, (_, i) => i * s.step);
  return (
    <Card level={3} title="Waiting on the limit" end={<span className="caption">Runs wait and carry on by themselves at the reset</span>}>
      <p className="use-compare">
        Runs waited {hoursText(waits.ms / 3_600_000)} on the limit{windowWords(waits.byWindow, waits.ms)}, most around {hourText(peak)}.
      </p>
      <div>
        <h4 className="use-sub">By day</h4>
        <Columns
          values={byDay}
          top={dayScale.top}
          ticks={ticks(dayScale)}
          names={days.map((d) => dayText(d))}
          every={7}
          tickText={(v) => (Number.isInteger(v) ? `${v} h` : hoursText(v))}
          height={120}
          readout="Point at a day to read it"
          label={(i) => `${dayText(days[i] ?? "")}: ${hoursText(byDay[i] ?? 0)} waited`}
          summary="Hours runs waited on the plan's limit, day by day."
        />
      </div>
      <div>
        <h4 className="use-sub">
          By hour of the day <span className="caption">· in your time</span>
        </h4>
        <Columns
          values={hours}
          top={hourScale.top}
          ticks={ticks(hourScale)}
          names={hours.map((_, h) => hourText(h))}
          every={6}
          tickText={(v) => (Number.isInteger(v) ? `${v} h` : hoursText(v))}
          marked={[peak]}
          height={120}
          readout="Point at an hour to read it"
          label={(h) => `${hourText(h)} to ${hourText((h + 1) % 24)}: ${hoursText(hours[h] ?? 0)} waited`}
          summary={`Hours waited on the plan's limit by hour of the day; most at ${hourText(peak)}.`}
        />
      </div>
      {waits.tickets.length > 0 && (
        <div>
          <h4 className="use-sub">Tickets that waited longest</h4>
          <ul className="use-tickets">
            {waits.tickets.map((ticket) => (
              <TicketRow key={ticket.key} ticket={ticket} under={[]} amount={hoursText(ticket.ms / 3_600_000)} />
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

// Use, and cost: by model, then by run, day and month.

/** How an agent's dollar figures are said, as it signs in: never a charge on a plan. */
export function costTerms(company: UsageCompany, kind: SignInKind | null) {
  if (kind === "subscription") return { title: "Use", end: "At API prices · not charged", column: "At API prices", total: "At API prices" };
  if (kind === "api_key") {
    return {
      title: "Cost",
      end: company === "anthropic" ? "At list prices, Claude Code's own estimate" : "An estimate at list prices",
      column: "At list prices",
      total: "At list prices",
    };
  }
  return { title: "Use", end: "At API prices", column: "At API prices", total: "At API prices" };
}

/** A dollar figure: "at least" where some cost is missing; where none is known, why. */
export function costText(company: UsageCompany, cost: { costUsd: number | null; costMissing: number }): string {
  if (cost.costUsd === null) return company === "openai" ? "Price not known for this model" : "Not said";
  return `${cost.costMissing > 0 ? "at least " : ""}${costWords(cost.costUsd)}`;
}

const tokensText = (n: number) => tokenWords(n).replace(/ tokens?$/, "");

type Cut = "run" | "day" | "month";
const CUTS: readonly { key: Cut; label: string }[] = [
  { key: "run", label: "By run" },
  { key: "day", label: "By day" },
  { key: "month", label: "By month" },
];

/** "December 2026"; a month the kept days cover in part says which days: "8 to 31 Dec". */
export function monthWords(month: MonthUse): { name: string; part: string | null } {
  const first = `${month.month}-01`;
  const next = new Date(`${first}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const last = new Date(next.getTime() - DAY_MS).toISOString().slice(0, 10);
  const name = new Date(`${first}T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const whole = month.firstDay === first && month.lastDay === last;
  return { name, part: whole ? null : month.firstDay === month.lastDay ? dayText(month.firstDay) : `${dayText(month.firstDay)} to ${dayText(month.lastDay)}` };
}

/** "13 Dec, 7:41 PM", in the reader's clock. */
const runTime = (ms: number) => {
  const at = new Date(ms);
  return `${at.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};

/** Recorded from a day in the period, and nothing since: "Codex's use is recorded from 14 Dec, and none is recorded since. It reviewed …". */
export function noneSinceWords(use: AgentUse): string {
  const { tool } = USAGE_COMPANIES[use.company];
  const u = use.unrecorded!;
  const ran = use.company === "openai" && u.calls > 0 ? `It reviewed ${plural(u.calls, "time")} before that` : `${plural(u.runs, "run")} used it before that`;
  return `${tool}'s use is recorded from ${dateWords(u.before)}, and none is recorded since. ${ran}, and those tokens were never kept.`;
}

/** The empty use: no Claude Code run, no Codex call. */
export const noUseWords = (company: UsageCompany) => (company === "openai" ? "No Codex calls in this period." : "No Claude Code runs in this period.");

function Figure({ company, span }: { company: UsageCompany; span: { costUsd: number | null; costMissing: number } }) {
  return <span title={span.costUsd === null ? undefined : costExact(span.costUsd)}>{costText(company, span)}</span>;
}

function UseCard({ kind, use, page, now, billing = null }: { kind: SignInKind | null; use: AgentUse; page: Page; now: number; billing?: ReactNode }) {
  const [cut, setCut] = useState<Cut>("run");
  const { company, total } = use;
  const terms = costTerms(company, kind);
  const known = knownWords(use, page, now);
  const models = page.companies.find((one) => one.company === company)?.models ?? [];
  const empty = total.runs === 0 && total.calls === 0 && use.byDay.length === 0;
  // Recorded from a day in the period, and nothing since: one line says both.
  const noneSince = empty && known !== null && use.unrecorded !== null;
  return (
    <Card level={3} title={terms.title} end={<span className="caption">{terms.end}</span>}>
      {billing !== null || (known !== null && !noneSince) ? (
        <div className="use-notes">
          {billing}
          {known !== null && !noneSince && <p className="caption use-known">{known}</p>}
        </div>
      ) : null}
      {noneSince ? (
        <p className="caption use-known">{noneSinceWords(use)}</p>
      ) : empty ? (
        <p className="caption">{noUseWords(company)}</p>
      ) : (
        <>
          <dl className="use-facts use-facts--three">
            <div>
              <dt className="caption">{terms.total}</dt>
              <dd>
                <Figure company={company} span={total} />
              </dd>
            </div>
            <div>
              <dt className="caption">Runs and tasks</dt>
              <dd>{total.runs}</dd>
            </div>
            <div>
              <dt className="caption">Tokens</dt>
              <dd title={tokenExact(tokenTotal(total.tokens))}>{tokensText(tokenTotal(total.tokens))}</dd>
            </div>
          </dl>
          {models.length > 0 && (
            <div>
              <h4 className="use-sub">By model</h4>
              <ModelTable company={company} models={models} column={terms.column} />
            </div>
          )}
        </>
      )}
      {(!empty || use.byMonth.length > 0) && (
        <div>
          <div className="use-switch" role="radiogroup" aria-label={`${USAGE_COMPANIES[company].tool}'s use`}>
            {CUTS.map((one) => (
              <button key={one.key} type="button" role="radio" aria-checked={cut === one.key} className="use-switch__one" onClick={() => setCut(one.key)}>
                {one.label}
              </button>
            ))}
          </div>
          {cut === "run" ? (
            <RunTable use={use} column={terms.column} />
          ) : cut === "day" ? (
            <DayTable company={company} days={use.byDay} column={terms.column} />
          ) : (
            <MonthTable company={company} months={use.byMonth} column={terms.column} />
          )}
        </div>
      )}
    </Card>
  );
}

function ModelTable({ company, models, column }: { company: UsageCompany; models: readonly PageModel[]; column: string }) {
  const frame = useModels();
  const kinds = { input: "Input", output: "Output", cacheRead: "Read from the cache", cacheWrite: "Written to the cache" } as const;
  return (
    <div className="use-table-box">
      <table className="use-table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            {Object.values(kinds).map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
            <th scope="col">{column}</th>
            <th scope="col">Runs</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model) => (
            <tr key={model.model ?? ""}>
              <th scope="row">{usageModelNameIn(frame, company, model.model)}</th>
              {(Object.keys(kinds) as (keyof typeof kinds)[]).map((kind) => (
                <td key={kind} data-label={kinds[kind]} title={tokenExact(model.tokens[kind])}>
                  {tokensText(model.tokens[kind])}
                </td>
              ))}
              <td data-label={column}>
                <Figure company={company} span={model} />
              </td>
              <td data-label="Runs">{model.runs}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Runs listed before Show all. */
export const RUNS_SHOWN = 10;

function RunTable({ use, column }: { use: AgentUse; column: string }) {
  const [all, setAll] = useState(false);
  if (use.byRun.length === 0) return <p className="caption">No run in this period.</p>;
  const calls = use.company === "openai" ? "Calls" : "Sessions";
  const runs = all ? use.byRun : use.byRun.slice(0, RUNS_SHOWN);
  return (
    <>
      <div className="use-table-box">
        <table className="use-table use-table--runs">
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Ended</th>
              <th scope="col">{calls}</th>
              <th scope="col">Tokens</th>
              <th scope="col">{column}</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.runId}>
                <th scope="row">
                  <RunName run={run} />
                </th>
                <td className="use-table__when" data-label="Ended">
                  {runTime(run.at)}
                </td>
                <td data-label={calls}>{run.calls}</td>
                <td data-label="Tokens" title={tokenExact(tokenTotal(run.tokens))}>
                  {tokensText(tokenTotal(run.tokens))}
                </td>
                <td data-label={column}>
                  <Figure company={use.company} span={run} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {runs.length < use.byRun.length ? (
        <Button variant="ghost" size="compact" onClick={() => setAll(true)}>
          Show all {use.byRun.length}
        </Button>
      ) : (
        use.runsInPeriod > use.byRun.length && <p className="caption">The newest {use.byRun.length} of {use.runsInPeriod} runs and tasks in this period.</p>
      )}
    </>
  );
}

/** A run by its ticket's key and title, linked to the ticket; a task of no ticket in plain words. */
function RunName({ run }: { run: RunUse }) {
  if (run.ticket === null) return <span className="use-run use-run--task">A task with no ticket</span>;
  return (
    <Link className="use-run" href={pathTo(PATHS.feature, { key: run.ticket })} title={run.title ?? undefined}>
      <span className="use-tickets__key">{run.ticket}</span>
      {run.title !== null && <span className="use-run__title"> {run.title}</span>}
    </Link>
  );
}

function SpanRow({ company, name, part, span, column }: { company: UsageCompany; name: string; part?: string | null; span: DayUse | MonthUse; column: string }) {
  return (
    <tr>
      <th scope="row">
        {name}
        {part && <span className="caption"> · {part}</span>}
      </th>
      <td data-label="Runs">{span.runs}</td>
      <td data-label="Tokens" title={tokenExact(tokenTotal(span.tokens))}>
        {tokensText(tokenTotal(span.tokens))}
      </td>
      <td data-label={column}>
        <Figure company={company} span={span} />
      </td>
    </tr>
  );
}

function SpanHead({ first, column }: { first: string; column: string }) {
  return (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        <th scope="col">Runs</th>
        <th scope="col">Tokens</th>
        <th scope="col">{column}</th>
      </tr>
    </thead>
  );
}

function DayTable({ company, days, column }: { company: UsageCompany; days: readonly DayUse[]; column: string }) {
  if (days.length === 0) return <p className="caption">No day in this period had any.</p>;
  return (
    <div className="use-table-box">
      <table className="use-table use-table--spans">
        <SpanHead first="Day" column={column} />
        <tbody>
          {[...days].reverse().map((day) => (
            <SpanRow key={day.day} company={company} name={dayText(day.day)} span={day} column={column} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MonthTable({ company, months, column }: { company: UsageCompany; months: readonly MonthUse[]; column: string }) {
  if (months.length === 0) return <p className="caption">No month has any.</p>;
  return (
    <>
      <div className="use-table-box">
        <table className="use-table use-table--spans">
          <SpanHead first="Month" column={column} />
          <tbody>
            {[...months].reverse().map((month) => {
              const { name, part } = monthWords(month);
              return <SpanRow key={month.month} company={company} name={name} part={part} span={month} column={column} />;
            })}
          </tbody>
        </table>
      </div>
      <p className="caption">Calendar months over the last 10 weeks, whatever the period.</p>
    </>
  );
}

// What OpenAI charged, from its billing (core's openai-billing.ts).

/** Where the admin key is set: the Codex card's form on Settings, Connectors. Read when drawn: the routes import this file. */
export const adminKeyPath = () => `${PATHS.settings}?tab=connectors&edit=codex`;

/**
 * The one line on an estimate when OpenAI's billing is not shown: how to show it (no admin key,
 * or no key told apart), that it is being read, or why it could not be.
 */
export function BillingLine({ charged }: { charged: CodexCharged }) {
  if (charged.state === "none") {
    return (
      <p className="caption use-known">
        <Link href={adminKeyPath()}>Add an OpenAI admin key in Settings</Link> to show what OpenAI charged, instead of an estimate.
      </p>
    );
  }
  if (charged.state === "choose") {
    return (
      <p className="caption use-known">
        <Link href={adminKeyPath()}>Choose which OpenAI key is Autopilot's in Settings</Link> to show what OpenAI charged, instead of an estimate.
      </p>
    );
  }
  return <p className="caption use-known">{charged.failed ?? "What OpenAI charged is being read from its billing: it shows here within a few minutes."}</p>;
}

/** "Read 12 min ago." and, when the last read failed, its line and what the figures are as of. Null: never read. */
export function billingAsOf(charged: CodexCharged, now: number): string | null {
  const text = charged.readAt === null ? null : ageText(now - charged.readAt);
  const age = text === null || text === "just now" ? text : `${text} ago`;
  if (charged.failed !== null) return `${charged.failed} The figures here are as read ${age ?? "before"}.`;
  return age === null ? null : `Read ${age}.`;
}

/** The first day of the period is before billing covers it: "What OpenAI charged is known from 14 Nov." Null otherwise. */
export function chargedFromWords(charged: CodexCharged, page: Page, now: number): string | null {
  return charged.from !== null && charged.from > periodStart(page, now) ? `What OpenAI charged is known from ${dateWords(charged.from)}.` : null;
}

/** The other keys on the account, together: never named. */
export const othersWords = (usd: number) => `Other keys on this OpenAI account: ${costWords(usd)} in the period.`;

/** Why a run's figure stays an estimate. */
export const RUN_ESTIMATE_WORDS = "OpenAI bills by day, not by run, so each run's figure is Codex's own estimate at list prices.";

/** Codex on a key, its billing read: what OpenAI charged Autopilot's key, by day, month and model; by run, the estimate. */
function ChargedCard({ charged, use, page, now }: { charged: CodexCharged; use: AgentUse; page: Page; now: number }) {
  const [cut, setCut] = useState<Cut>("day");
  const from = chargedFromWords(charged, page, now);
  // The reviews before Codex's use was recorded: said while the billing read does not reach back over them.
  const unrecorded = from !== null ? knownWords(use, page, now) : null;
  const asOf = billingAsOf(charged, now);
  const tokens = tokenTotal(charged.total.tokens);
  return (
    <Card level={3} title="Cost" end={<span className="caption">From OpenAI's billing</span>}>
      {(asOf !== null || from !== null) && (
        <div className="use-notes">
          {asOf !== null && <p className="caption use-known">{asOf}</p>}
          {from !== null && <p className="caption use-known">{from}</p>}
          {unrecorded !== null && <p className="caption use-known">{unrecorded}</p>}
        </div>
      )}
      <dl className="use-facts use-facts--three">
        <div>
          <dt className="caption">Charged by OpenAI</dt>
          <dd title={costExact(charged.total.costUsd)}>{costWords(charged.total.costUsd)}</dd>
        </div>
        <div>
          <dt className="caption">Requests</dt>
          <dd>{charged.total.requests.toLocaleString("en-US")}</dd>
        </div>
        <div>
          <dt className="caption">Tokens</dt>
          <dd title={tokenExact(tokens)}>{tokensText(tokens)}</dd>
        </div>
      </dl>
      <p className="use-others">{othersWords(charged.othersUsd)}</p>
      {charged.byModel.length > 0 && (
        <div>
          <h4 className="use-sub">By model</h4>
          <ChargedModelTable models={charged.byModel} />
        </div>
      )}
      <div>
        <div className="use-switch" role="radiogroup" aria-label="Codex's cost">
          {CUTS.map((one) => (
            <button key={one.key} type="button" role="radio" aria-checked={cut === one.key} className="use-switch__one" onClick={() => setCut(one.key)}>
              {one.label}
            </button>
          ))}
        </div>
        {cut === "run" ? (
          <>
            <RunTable use={use} column="Estimate" />
            <p className="caption">{RUN_ESTIMATE_WORDS}</p>
          </>
        ) : cut === "day" ? (
          <ChargedDayTable days={charged.byDay} />
        ) : (
          <ChargedMonthTable months={charged.byMonth} />
        )}
      </div>
    </Card>
  );
}

function ChargedHead({ first }: { first: string }) {
  return (
    <thead>
      <tr>
        <th scope="col">{first}</th>
        <th scope="col">Requests</th>
        <th scope="col">Tokens</th>
        <th scope="col">Charged</th>
      </tr>
    </thead>
  );
}

function ChargedRow({ name, part, span }: { name: string; part?: string | null; span: ChargedDay | ChargedMonth }) {
  const tokens = tokenTotal(span.tokens);
  return (
    <tr>
      <th scope="row">
        {name}
        {part && <span className="caption"> · {part}</span>}
      </th>
      <td data-label="Requests">{span.requests}</td>
      <td data-label="Tokens" title={tokenExact(tokens)}>
        {tokensText(tokens)}
      </td>
      <td data-label="Charged" title={costExact(span.costUsd)}>
        {costWords(span.costUsd)}
      </td>
    </tr>
  );
}

function ChargedDayTable({ days }: { days: readonly ChargedDay[] }) {
  if (days.length === 0) return <p className="caption">OpenAI charged Autopilot's key nothing in this period.</p>;
  return (
    <div className="use-table-box">
      <table className="use-table use-table--spans">
        <ChargedHead first="Day" />
        <tbody>
          {[...days].reverse().map((day) => (
            <ChargedRow key={day.day} name={dayText(day.day)} part={day.soFar ? "today so far" : null} span={day} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ChargedMonthTable({ months }: { months: readonly ChargedMonth[] }) {
  if (months.length === 0) return <p className="caption">No month has any.</p>;
  return (
    <>
      <div className="use-table-box">
        <table className="use-table use-table--spans">
          <ChargedHead first="Month" />
          <tbody>
            {[...months].reverse().map((month) => {
              const { name, part } = monthWords({ ...month, runs: 0, calls: 0, costMissing: 0 });
              return <ChargedRow key={month.month} name={name} part={part} span={month} />;
            })}
          </tbody>
        </table>
      </div>
      <p className="caption">Calendar months of what OpenAI's billing has been read for, whatever the period.</p>
    </>
  );
}

function ChargedModelTable({ models }: { models: readonly ChargedModel[] }) {
  const kinds = { input: "Input", output: "Output", cacheRead: "Read from the cache", cacheWrite: "Written to the cache" } as const;
  return (
    <div className="use-table-box">
      <table className="use-table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            {Object.values(kinds).map((label) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
            <th scope="col">Charged</th>
            <th scope="col">Requests</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model) => (
            <tr key={model.model ?? ""}>
              <th scope="row">{model.model ?? "Other charges"}</th>
              {(Object.keys(kinds) as (keyof typeof kinds)[]).map((kind) => (
                <td key={kind} data-label={kinds[kind]} title={tokenExact(model.tokens[kind])}>
                  {tokensText(model.tokens[kind])}
                </td>
              ))}
              <td data-label="Charged" title={costExact(model.costUsd)}>
                {costWords(model.costUsd)}
              </td>
              <td data-label="Requests">{model.requests}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
