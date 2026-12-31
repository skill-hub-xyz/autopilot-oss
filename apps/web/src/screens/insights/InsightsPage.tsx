import { useState } from "react";
import { INSIGHTS_PERIODS, insightsPath, isInsightsPeriod, readInsights, type InsightsData, type InsightsPeriod } from "@autopilot/core/screens";
import { apiGet } from "../../api/client";
import { useResource } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, InsightsIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { PillSelect } from "../../components/PillSelect";
import { useNow } from "../../lib/hooks";
import { useModelName } from "../../lib/models";
import type { Params } from "../../lib/router";
import { inAddress, putInAddress } from "../security/parts";
import { Ball } from "./Ball";
import { dayText, repoName } from "./format";
import { CostCard, Flow, Headline, LimitCard, PeopleCard, QualityCard, TeamCard } from "./Sections";
import { ViewSwitch, useTicketsView } from "../mine";
import "./insights.css";

const isInsights = (body: unknown): body is InsightsData => readInsights(body) !== null;

const ANY = "";

interface Filter {
  period: InsightsPeriod;
  repo: string;
  model: string;
}

function filterInAddress(): Filter {
  const days = Number(inAddress("period"));
  return {
    period: isInsightsPeriod(days) ? days : 30,
    repo: inAddress("repo") ?? ANY,
    model: inAddress("model") ?? ANY,
  };
}

/**
 * Insights: where a ticket's time goes, what Autopilot ships, how well, and what it costs, for
 * one person and for a team. One answer for the whole page (core's screens/insights.ts); the
 * period and the filters cut all of it and are kept in the address. What the Usage page shows
 * (the plan's limit, cost by company and model, the tickets that used most) is not drawn again:
 * the page says the line that matters here and leads there. Nobody is ranked. Whose tickets: an
 * admin's person dropdown, as on every screen (Team, step 4): Me, Everyone with a row for each
 * person, or one person's page as they see it. A member sees their own, with no money.
 */
export function InsightsPage(_props: { params: Params }) {
  const now = useNow();
  const modelName = useModelName();
  const session = useSignedIn();
  const self = session?.login ?? "";
  const [filter, setFilter] = useState<Filter>(filterInAddress);
  const whose = useTicketsView();
  const key = insightsPath({
    period: filter.period,
    ...(whose.shown !== null ? { view: whose.shown } : {}),
    ...(filter.repo !== ANY ? { repo: filter.repo } : {}),
    ...(filter.model !== ANY ? { model: filter.model } : {}),
  });
  const insights = useResource(key, (signal) => apiGet(key, isInsights, signal), { refreshMs: 5 * 60_000 });
  const data = insights.data;

  const set = (changes: Partial<Filter>) => {
    const next = { ...filter, ...changes };
    setFilter(next);
    putInAddress({
      period: next.period === 30 ? null : String(next.period),
      repo: next.repo || null,
      model: next.model || null,
    });
  };

  // Whether the page reads as a team's. Everyone: more than one person has tickets. A person's page
  // says nothing of anyone else's tickets: a team's, unless they are the team's only person.
  const team = data?.shown !== undefined && data.shown.view !== "everyone" ? data.shown.alone !== true : (data?.senders ?? 0) > 1;
  return (
    <>
      <PageHeader
        title="Insights"
        meta={
          <p className="caption">
            {data && (
              <>
                {dayText(data.from)} to {dayText(data.to)} ·{" "}
              </>
            )}
            <DataAge at={data?.generatedAt ?? null} failed={insights.error !== null} />
          </p>
        }
      />
      <div className="insights">
        <div className="ins-filters" role="group" aria-label="What the page covers">
          <div className="ins-periods" role="radiogroup" aria-label="Period">
            {INSIGHTS_PERIODS.map((days) => (
              <button
                key={days}
                type="button"
                role="radio"
                aria-checked={filter.period === days}
                className="ins-period"
                onClick={() => set({ period: days })}
              >
                {days} days
              </button>
            ))}
          </div>
          <ViewSwitch word={data?.shown} shown={whose.shown} onChange={whose.set} />
          <PillSelect
            label="Repository"
            value={filter.repo}
            options={[{ value: ANY, label: "All repositories" }, ...(data?.repos ?? []).map((repo) => ({ value: repo, label: repoName(repo) }))]}
            onChange={(value) => set({ repo: value })}
          />
          <PillSelect
            label="Model"
            value={filter.model}
            options={[{ value: ANY, label: "All models" }, ...(data?.modelNames ?? []).map((model) => ({ value: model, label: modelName(model) }))]}
            onChange={(value) => set({ model: value })}
          />
        </div>

        {data === null ? (
          insights.error === null ? (
            <div className="ins-loading" aria-busy="true">
              <p className="caption">Adding up the period</p>
            </div>
          ) : (
            <EmptyState
              role="alert"
              icon={<AlertIcon />}
              line="The request failed"
              detail={`Insights could not be loaded. ${insights.error}`}
              action={
                <Button variant="tertiary" onClick={insights.reload}>
                  Retry
                </Button>
              }
            />
          )
        ) : data.shown?.notInTeam ? (
          <div className="ui-card">
            <EmptyState
              icon={<InsightsIcon />}
              line="This person is not in the team"
              detail="There is nothing of theirs to add up. Pick someone in the list."
            />
          </div>
        ) : data.tickets.length === 0 && data.firstSendAt === null ? (
          <div className="ui-card">
            <EmptyState
              icon={<InsightsIcon />}
              line="Nothing to add up yet"
              detail="Insights fill in as tickets go through Autopilot. The first bar shows when you send a ticket."
            />
          </div>
        ) : (
          <>
            {insights.error !== null && (
              <Notice
                action={
                  <Button variant="tertiary" size="compact" onClick={insights.reload}>
                    Retry
                  </Button>
                }
              >
                The request failed. {insights.error} Showing what was loaded before.
              </Notice>
            )}
            <Headline data={data} />
            <Ball tickets={data.tickets} totals={data.totals} team={team} now={now} />
            <Flow flow={data.flow} stuck={data.stuck} today={data.to} team={team} />
            <div className="ins-pair">
              <QualityCard quality={data.quality} />
              <div className="ins-stack">
                <CostCard models={data.models} repoCost={data.repoCost} />
                <LimitCard limit={data.limit} team={team} />
              </div>
            </div>
            {data.people !== undefined && <TeamCard people={data.people} pick={whose.set} />}
            <PeopleCard
              you={data.you}
              team={team}
              senders={data.senders}
              self={self}
              mergedByOther={data.mergedByOther}
              shipped={data.headline.shipped}
              autoApproved={data.autoApproved ?? 0}
              autoMerged={data.autoMerged ?? 0}
            />
          </>
        )}
      </div>
    </>
  );
}
