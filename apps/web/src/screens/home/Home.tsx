import { useUpdating } from "../../api/actions";
import type { HomeScreen } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, PauseIcon, PlayIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { StatusMark } from "../../components/StatusPill";
import { LateWaits } from "../../components/Waiting";
import { formatAge, formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { Activity } from "./Activity";
import { Backlog } from "./Backlog";
import { fixingIn } from "./FixRow";
import { Held, heldIn } from "./Held";
import { InFlight } from "./InFlight";
import { NeedsReview } from "./NeedsReview";
import { NeedsYou } from "./NeedsYou";
import { Production } from "./Production";
import { RepoReadiness } from "./RepoReadiness";
import { SetupStrip } from "./SetupStrip";
import { StartHere } from "./StartHere";
import { Summary } from "./Summary";
import { TokenWelcome } from "./TokenWelcome";
import { UnlinkedLine } from "./UnlinkedLine";
import type { HomeState } from "./useHome";
import { NoLinkLine, ViewSwitch, type Shown } from "../mine";
import "./home.css";

/** The pause switch, as the frame reads it, and turning it. */
export interface PauseState {
  /** Null while it is not known: then nothing is said and there is no button. */
  paused: boolean | null;
  turning: boolean;
  error: string | null;
  turn: () => void;
  /** False: the person may not turn it (a member): the state is shown, with no button. Left out: they may. */
  canTurn?: boolean;
}

const UNKNOWN_PAUSE: PauseState = { paused: null, turning: false, error: null, turn: () => {} };

const MINUTE = 60_000;

/**
 * How old the data on screen is: that of its oldest source. Each source is read live, but
 * the answer about pull requests is reused for up to a minute, and a source that failed
 * leaves its last answer in place.
 */
function dataAge(data: HomeScreen, now: number): { iso: string; text: string } | null {
  const times = [data.generatedAt, data.githubAt ?? null, data.backlogAt ?? null]
    .filter((iso): iso is string => typeof iso === "string" && !Number.isNaN(Date.parse(iso)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const iso = times[0];
  if (iso === undefined) return null;
  if (now - Date.parse(iso) < MINUTE) return { iso, text: "Data under a minute old" };
  return { iso, text: `Data ${formatAge(iso, now)} old` };
}

/** Grey bars in the shape of the page, shown until the first answer arrives. */
function HomeSkeleton() {
  return (
    <div className="home" aria-busy="true">
      <p className="visually-hidden" role="status">
        Loading Home
      </p>
      <div className="summary" aria-hidden="true">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="summary__tile">
            <span className="skeleton" />
          </div>
        ))}
      </div>
      <div className="home__main">
        <Card title="Backlog">
          <div className="home__skeleton-lines" aria-hidden="true">
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        </Card>
      </div>
      <div className="home__side">
        <Card title="Activity">
          <div className="home__skeleton-lines" aria-hidden="true">
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        </Card>
      </div>
    </div>
  );
}

/**
 * Home: what waits on a person, the runs going now, four numbers, the scored backlog with
 * Start on each ticket a session can take, the repositories' readiness, production and what
 * happened.
 * Autopilot's own tickets, in every state, are Development's. While nothing runs and nothing
 * waits, as before the first run, Home offers a ticket to start with: the best ready one, or
 * else one that only lacks details.
 *
 * It draws the state it is given. Loading that state is `useHome`'s job, and turning the
 * pause switch is the page's.
 */
export function Home({
  home,
  pause = UNKNOWN_PAUSE,
  view,
  now: fixedNow,
}: {
  home: HomeState;
  pause?: PauseState;
  /** Whose tickets the page asks for, and an admin's switch. Left out: no switch. */
  view?: { shown: Shown; set: (shown: Shown) => void };
  /** The time ages are measured against. Left out, it is the clock. */
  now?: number;
}) {
  const clock = useNow();
  // An action waits for its change to show (api/actions.tsx): Home is read again until it does.
  const updating = useUpdating();
  const { data, loading, error, reload } = home;

  if (data === null) {
    return (
      <>
        <PageHeader title="Home" />
        {error === null ? (
          <HomeSkeleton />
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line="The request failed"
                detail={`Home could not be loaded. ${error}`}
                action={
                  <Button variant="tertiary" onClick={reload}>
                    Retry
                  </Button>
                }
              />
            </div>
          </div>
        )}
      </>
    );
  }

  // The clock ticks every half minute, so a fresh answer can be newer than it.
  const now = fixedNow ?? Math.max(clock, Date.parse(data.generatedAt) || 0);
  const updated = formatAgo(data.generatedAt, now);
  const age = dataAge(data, now);
  // While nothing runs and nothing waits, Home offers the best ticket to start with.
  const fixes = fixingIn(data.tickets);
  const idle = data.gates.length === 0 && (data.inFlight ?? []).length === 0 && fixes.length === 0;

  return (
    <>
      <PageHeader
        title="Home"
        meta={
          <>
            {pause.paused !== null && (
              <StatusMark
                tone={pause.paused ? "pending" : "success"}
                label={pause.paused ? "Autopilot paused" : "Autopilot running"}
              />
            )}
            {age !== null && (
              <p className="caption">
                {updating ? "Updating" : <time dateTime={age.iso}>{age.text}</time>}
              </p>
            )}
          </>
        }
      >
        {view && <ViewSwitch word={data.view} shown={view.shown} onChange={view.set} />}
        {pause.paused !== null && pause.canTurn !== false && (
          <Button
            variant="tertiary"
            icon={pause.paused ? <PlayIcon /> : <PauseIcon />}
            disabled={pause.turning}
            onClick={pause.turn}
          >
            {pause.turning ? (pause.paused ? "Resuming" : "Pausing") : pause.paused ? "Resume" : "Pause"}
          </Button>
        )}
        <Button variant="tertiary" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </PageHeader>
      <div className="home">
        {error !== null && (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={reload}>
                Retry
              </Button>
            }
          >
            The request failed. {error}
            {updated !== "" && ` Showing what was loaded ${updated}.`}
          </Notice>
        )}
        {pause.error !== null && (
          <Notice>
            Autopilot was not {pause.paused ? "resumed" : "paused"}. {pause.error}
          </Notice>
        )}
        <TokenWelcome welcome={data.token} now={now} />
        <NoLinkLine word={data.view} />
        <UnlinkedLine count={data.unlinked} />
        <LateWaits kinds={["run", "merge"]} />
        <SetupStrip items={data.setup} now={now} />
        <NeedsYou gates={data.gates} cards={data.cards} now={now} security={data.security} />
        <NeedsReview reviews={data.reviews} now={now} />
        {idle && data.backlog !== undefined && (
          <StartHere backlog={data.backlog} suggested={data.suggested ?? null} primary />
        )}
        <InFlight runs={data.inFlight ?? []} fixes={fixes} canStop={data.canStop === true} now={now} onChanged={reload} />
        <Held tickets={heldIn(data.tickets)} now={now} />
        {data.summary && (
          <Summary summary={data.summary} shippedWeek={data.shippedWeek} weekAgo={data.weekAgo} pulls={data.openPullsDetail} now={now} />
        )}
        <div className="home__main">
          <Backlog backlog={data.backlog} summary={data.summary} />
        </div>
        <div className="home__side">
          {data.repos && data.repos.length > 0 && <RepoReadiness repos={data.repos} now={now} />}
          <Production production={data.production} now={now} />
          <Activity
            events={data.activity}
            now={now}
            merged30={data.summary?.merged30 ?? null}
            mergedMore={data.summary?.mergedMore === true}
          />
        </div>
      </div>
    </>
  );
}
