import { useId, useState } from "react";
import { useUpdating } from "../../api/actions";
import { useResource } from "../../api/resource";
import type { RepoKey, StaleRepo } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge, ageText } from "../../components/DataAge";
import { RefreshIcon, SearchIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { Tabs, tabPanelId } from "../../components/Tabs";
import { LateWaits } from "../../components/Waiting";
import { useNow } from "../../lib/hooks";
import { repoLabel } from "../../lib/labels";
import type { Params } from "../../lib/router";
import {
  COMMITS_KEY,
  FEATURES_KEY,
  PULLS_KEY,
  TICKETS_KEY,
  getCommits,
  getFeatures,
  getPulls,
  getTickets,
} from "./api";
import { FeaturesTable, featureShown, type FeatureFilter } from "./Features";
import { matches, Loaded, Toggle } from "./parts";
import { PullsTable, pullShown, type PullFilter, type PullNews } from "./Pulls";
import { CommitsTable, TicketsTable, ticketShown, type TicketFilter } from "./Tickets";
import { News } from "../home/News";
import { QUEUE_KEY, getQueue } from "../queue/api";
import { QueueCard } from "../queue/Queue";
import { SendBarSeveral, SendSeveral, type SendingSeveral } from "./SendSeveral";
import "./development.css";
import { NoLinkLine, ViewSwitch, useTicketsView, withView } from "../mine";

export type TabKey = "features" | "queue" | "pulls" | "tickets" | "commits";

const TAB_KEYS: readonly TabKey[] = ["features", "queue", "pulls", "tickets", "commits"];

/** How often a tab asks again while it is looked at. */
export const REFRESH_MS = 60_000;

/** The tab an address asks for, as in /development?tab=pulls. */
function tabFromAddress(): TabKey {
  const asked = new URLSearchParams(window.location.search).get("tab");
  return TAB_KEYS.find((key) => key === asked) ?? "features";
}

const PLACEHOLDER: Record<TabKey, string> = {
  features: "Filter features",
  queue: "",
  pulls: "Filter pull requests",
  tickets: "Filter tickets",
  commits: "Filter commits",
};

/** "GitHub could not list Mobile's pull requests; the others are shown." */
function unreadLine(unread: readonly RepoKey[], what: string): string | null {
  if (unread.length === 0) return null;
  const names = unread.map((repo) => repoLabel(repo)).join(" and ");
  return `GitHub could not list ${names}'s ${what} just now. The others are shown.`;
}

/** "GitHub did not answer for Mobile just now. Its pull requests are shown as they were 4 min ago." */
function staleLine(stale: readonly StaleRepo[], what: string, now: number): string | null {
  if (stale.length === 0) return null;
  return stale
    .map((each) => {
      const age = ageText(now - Date.parse(each.at));
      const when = age === "just now" ? "a moment ago" : `${age} ago`;
      return `GitHub did not answer for ${repoLabel(each.repo)} just now. Its ${what} are shown as they were ${when}.`;
    })
    .join(" ");
}

/** What a list leaves out, and what it shows from before. */
function ListNotes({ unread, stale, what, now }: { unread: readonly RepoKey[]; stale: readonly StaleRepo[]; what: string; now: number }) {
  const missing = unreadLine(unread, what);
  const old = staleLine(stale, what, now);
  return (
    <>
      {missing !== null && <p className="caption dev-note">{missing}</p>}
      {old !== null && <p className="caption dev-note">{old}</p>}
    </>
  );
}

/**
 * Development: Autopilot's features across the repositories, each repository's share and what
 * is next; every open pull request, agent and human, with Merge or Ask Codex; the team's open
 * tickets; and the newest commits. Each tab reads live, says how old its data is, and keeps
 * its last answer when a refresh fails.
 */
export function DevelopmentPage(_props: { params: Params }) {
  const now = useNow();
  const idBase = useId();
  const [tab, setTab] = useState<TabKey>(tabFromAddress);
  const [words, setWords] = useState("");
  const [featureFilter, setFeatureFilter] = useState<FeatureFilter>(null);
  const [pullFilter, setPullFilter] = useState<PullFilter>(null);
  const [ticketFilter, setTicketFilter] = useState<TicketFilter>(null);
  const [news, setNews] = useState<PullNews | null>(null);
  // An action waits for its change to show (api/actions.tsx): the tabs are read again until it does.
  const updating = useUpdating();

  // Whose tickets: the person's own and the unassigned ones, or everyone's for an admin who asks.
  const view = useTicketsView();
  const everyone = view.shown;
  // Features and pull requests are read at once: the tab's count says how many are open.
  const features = useResource(withView(FEATURES_KEY, everyone), (signal) => getFeatures(signal, everyone), { refreshMs: REFRESH_MS });
  const pulls = useResource(withView(PULLS_KEY, everyone), (signal) => getPulls(signal, everyone), { refreshMs: REFRESH_MS });
  const tickets = useResource(tab === "tickets" ? withView(TICKETS_KEY, everyone) : null, (signal) => getTickets(signal, everyone), {
    refreshMs: REFRESH_MS,
  });
  const commits = useResource(tab === "commits" ? COMMITS_KEY : null, getCommits, { refreshMs: REFRESH_MS });
  // The Queue is the whole team's: a stack of tickets crosses people.
  // Read only when its tab is open, as the tickets are.
  const queue = useResource(tab === "queue" ? QUEUE_KEY : null, getQueue, { refreshMs: REFRESH_MS });
  const waitingCount = queue.data?.tickets.filter((row) => row.stands === "held" || row.stands === "turn" || row.stands === "ordering").length ?? 0;
  // Tickets ticked in the Tickets tab, and the sheet that sends them.
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const [several, setSeveral] = useState<SendingSeveral | null>(null);
  const shown = { features, queue, pulls, tickets, commits }[tab];
  // Commits are the team's, whoever's tickets they close: that tab has no switch.
  const viewWord = shown.data !== null && "view" in shown.data ? shown.data.view : undefined;

  const tabs = [
    { key: "features" as const, label: "Features" },
    // The count is of the tickets waiting to start; none, no count.
    { key: "queue" as const, label: "Queue", ...(waitingCount > 0 ? { count: waitingCount } : {}) },
    pulls.data ? { key: "pulls" as const, label: "Pull requests", count: pulls.data.pulls.length } : { key: "pulls" as const, label: "Pull requests" },
    { key: "tickets" as const, label: "Tickets" },
    { key: "commits" as const, label: "Commits" },
  ];
  const pick = (key: TabKey) => {
    setTab(key);
    setWords("");
  };
  const merged = () => {
    pulls.reload();
    features.reload();
  };
  const featureKeys = new Set(features.data?.features.map((row) => row.key) ?? []);

  return (
    <>
      <PageHeader
        title="Development"
        meta={
          <p className="caption">
            Linear and GitHub ·{" "}
            <DataAge at={shown.data?.generatedAt ?? null} failed={shown.error !== null} updating={updating} />
          </p>
        }
      >
        <ViewSwitch word={viewWord} shown={everyone} onChange={view.set} />
        <Button
          variant="tertiary"
          icon={<RefreshIcon />}
          disabled={shown.loading}
          onClick={() => {
            shown.reload();
            if (tab !== "pulls") pulls.reload();
          }}
        >
          {shown.loading ? "Refreshing" : "Refresh"}
        </Button>
      </PageHeader>
      <div className="development">
        <NoLinkLine word={viewWord} />
        <LateWaits />
        <Tabs label="Development" idBase={idBase} tabs={tabs} selected={tab} onSelect={pick} />
        {tab !== "queue" && several === null && <div className="dev-filters">
          <label className="dev-filter">
            <SearchIcon />
            <span className="visually-hidden">{PLACEHOLDER[tab]}</span>
            <input
              type="search"
              className="dev-filter__input"
              placeholder={PLACEHOLDER[tab]}
              value={words}
              onChange={(event) => setWords(event.target.value)}
            />
          </label>
          {tab === "features" && (
            <>
              <Toggle label="In flight" on={featureFilter === "in_flight"} onChange={(on) => setFeatureFilter(on ? "in_flight" : null)} />
              <Toggle label="Merged, 30 days" on={featureFilter === "merged_30"} onChange={(on) => setFeatureFilter(on ? "merged_30" : null)} />
            </>
          )}
          {tab === "pulls" && (
            <>
              <Toggle label="By Autopilot" on={pullFilter === "agent"} onChange={(on) => setPullFilter(on ? "agent" : null)} />
              <Toggle label="By people" on={pullFilter === "people"} onChange={(on) => setPullFilter(on ? "people" : null)} />
              <Toggle label="Yours" on={pullFilter === "yours"} onChange={(on) => setPullFilter(on ? "yours" : null)} />
            </>
          )}
          {tab === "tickets" && (
            <>
              <Toggle label="With Autopilot" on={ticketFilter === "with"} onChange={(on) => setTicketFilter(on ? "with" : null)} />
              <Toggle label="Not sent" on={ticketFilter === "without"} onChange={(on) => setTicketFilter(on ? "without" : null)} />
            </>
          )}
        </div>}

        <div role="tabpanel" id={tabPanelId(idBase, tab)} aria-labelledby={`${idBase}-tab-${tab}`} className="dev-panel">
          {tab === "features" && (
            <Card title="Features" end={<p className="caption">Autopilot's tickets, each repository's share</p>}>
              <div className="dev-table">
                <Loaded resource={features} what="the features" skeleton={<FeaturesTable rows={[]} now={now} loading />}>
                  {(data) => (
                    <FeaturesTable
                      rows={data.features.filter(
                        (row) => featureShown(row, featureFilter, now) && matches(words, row.key, row.title),
                      )}
                      now={now}
                    />
                  )}
                </Loaded>
              </div>
            </Card>
          )}

          {tab === "queue" && (
            <Loaded resource={queue} what="the Queue" skeleton={<Card title="Queue"><span className="skeleton" /></Card>}>
              {(data) => <QueueCard page={data} now={now} />}
            </Loaded>
          )}

          {tab === "pulls" && (
            <Card title="Open pull requests" end={<p className="caption">All repos, agent and human</p>}>
              {news !== null &&
                (news.tone === "failed" ? (
                  <Notice
                    action={
                      <Button variant="ghost" size="compact" onClick={() => setNews(null)}>
                        Dismiss
                      </Button>
                    }
                  >
                    {news.text}
                  </Notice>
                ) : (
                  <News onDismiss={() => setNews(null)}>{news.text}</News>
                ))}
              <div className="dev-table">
                <Loaded resource={pulls} what="the pull requests" skeleton={<PullsTable rows={[]} now={now} canReview={false} loading onNews={setNews} onMerged={merged} />}>
                  {(data) => (
                    <>
                      <ListNotes unread={data.unread} stale={data.stale} what="pull requests" now={now} />
                      <PullsTable
                        rows={data.pulls.filter(
                          (row) =>
                            pullShown(row, pullFilter) &&
                            matches(words, row.title, row.fullName, row.ticketKey, row.author.login, `#${row.number}`),
                        )}
                        now={now}
                        canReview={data.canReview}
                        onNews={setNews}
                        onMerged={merged}
                      />
                      {data.more && <p className="caption dev-note">More are open than are listed: the most recently changed are shown.</p>}
                    </>
                  )}
                </Loaded>
              </div>
            </Card>
          )}

          {tab === "tickets" && several !== null && (
            <SendSeveral
              sending={several}
              onChange={setSeveral}
              onDone={(sent) => {
                setSeveral(null);
                if (sent) setTicked([]);
              }}
              onQueue={() => {
                setSeveral(null);
                setTicked([]);
                pick("queue");
              }}
            />
          )}

          {tab === "tickets" && several === null && (
            <Card title="Tickets" end={<p className="caption">The team's open tickets</p>}>
              <div className="dev-table">
                <Loaded resource={tickets} what="the tickets" skeleton={<TicketsTable rows={[]} now={now} loading />}>
                  {(data) => (
                    <>
                      <TicketsTable
                        rows={data.tickets.filter(
                          (row) => ticketShown(row, ticketFilter) && matches(words, row.key, row.title, row.state),
                        )}
                        now={now}
                        ticks={{
                          picked: ticked,
                          // From the list as it is now, not as it was drawn: the header's box ticks each row in one go.
                          onTick: (key, on) =>
                            setTicked((was) => (on ? (was.includes(key) ? was : [...was, key]) : was.filter((one) => one !== key))),
                        }}
                      />
                      {data.more && (
                        <p className="caption dev-note">
                          More are open than were read: the {data.tickets.length} most recently changed are shown.
                        </p>
                      )}
                      {ticked.length > 0 && (
                        <SendBarSeveral
                          count={ticked.length}
                          onSend={() => setSeveral({ tickets: ticked.flatMap((key) => data.tickets.filter((row) => row.key === key)), order: "auto" })}
                          onClear={() => setTicked([])}
                        />
                      )}
                    </>
                  )}
                </Loaded>
              </div>
            </Card>
          )}

          {tab === "commits" && (
            <Card title="Commits" end={<p className="caption">The newest on each repository's default branch</p>}>
              <div className="dev-table">
                <Loaded resource={commits} what="the commits" skeleton={<CommitsTable rows={[]} now={now} features={featureKeys} loading />}>
                  {(data) => (
                    <>
                      <ListNotes unread={data.unread} stale={data.stale} what="commits" now={now} />
                      <CommitsTable
                        rows={data.commits.filter((row) => matches(words, row.sha, row.title, row.author, row.ticketKey))}
                        now={now}
                        features={featureKeys}
                      />
                    </>
                  )}
                </Loaded>
              </div>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
