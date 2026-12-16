import { apiGet } from "../../api/client";
import { useResource, type Resource } from "../../api/resource";
import type { EnvironmentsData, Health, ServiceRow } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { DataTable, type Column } from "../../components/DataTable";
import { ExternalLink } from "../../components/ExternalLink";
import { RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { repoLabel, type Tone } from "../../lib/labels";
import type { Params } from "../../lib/router";
import { joinWords, regionAge } from "../runners/sources";
import "./environments.css";

/** Environments asks again this often while it is looked at. */
export const ENVIRONMENTS_REFRESH_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isEnvironments(body: unknown): body is EnvironmentsData {
  return (
    isRecord(body) &&
    Array.isArray(body.services) &&
    Array.isArray(body.sync) &&
    typeof body.overall === "string" &&
    isRecord(body.sources) &&
    typeof body.generatedAt === "string"
  );
}

export const ENVIRONMENTS_PATH = "/api/environments";
const getEnvironments = (signal?: AbortSignal) => apiGet(ENVIRONMENTS_PATH, isEnvironments, signal);

const HEALTH: Record<Health, { label: string; tone: Tone }> = {
  healthy: { label: "Healthy", tone: "success" },
  degraded: { label: "Degraded", tone: "attention" },
  down: { label: "Down", tone: "error" },
  unknown: { label: "Not known", tone: "neutral" },
};

const OVERALL: Record<Health, string> = {
  healthy: "All healthy",
  degraded: "Degraded",
  down: "Down",
  unknown: "Health not known",
};

/** Environments, as the router shows it. */
export function EnvironmentsPage(_props: { params: Params }) {
  const environments = useResource(ENVIRONMENTS_PATH, getEnvironments, { refreshMs: ENVIRONMENTS_REFRESH_MS });
  return <Environments environments={environments} />;
}

export function Environments({ environments }: { environments: Resource<EnvironmentsData> }) {
  const now = useNow();
  const data = environments.data;
  return (
    <div className="environments">
      <PageHeader title="Environments" />
      {data === null ? (
        environments.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={environments.reload}>
                Try again
              </Button>
            }
          >
            {environments.error}
          </Notice>
        ) : (
          <Card title="Production">
            <p className="visually-hidden" role="status">
              Loading Environments
            </p>
            <DataTable caption="Production" columns={columns(0)} rows={[]} rowKey={() => ""} skeletonRows={4} />
          </Card>
        )
      ) : (
        <Production data={data} fetched={environments} now={now} />
      )}
      <aside className="environments__note">
        <h2 className="environments__note-title">One environment today</h2>
        <p className="caption">
          Each merge deploys straight to production. There is no preview or staging environment for a change to go
          through first.
        </p>
      </aside>
    </div>
  );
}

/**
 * "In sync with main in all 3 repos", or which repositories production is behind, or for
 * which that is not known.
 */
function syncLine(data: EnvironmentsData): string {
  const behind = data.sync.filter((repo) => repo.inSync === false).map((repo) => repoLabel(repo.repo));
  const unknown = data.sync.filter((repo) => repo.inSync === null).map((repo) => repoLabel(repo.repo).toLowerCase());
  if (behind.length === 0 && unknown.length === 0) return `In sync with main in all ${data.sync.length} repos`;
  const parts = [];
  if (behind.length > 0) parts.push(`${joinWords(behind)} ${behind.length === 1 ? "is" : "are"} behind main`);
  if (unknown.length > 0) parts.push(`${parts.length > 0 ? "sync" : "Sync"} with main not known for ${joinWords(unknown)}`);
  return parts.join(" · ");
}

function lastDeployLine(data: EnvironmentsData, now: number): string | null {
  const last = data.lastDeploy;
  if (last === null) return null;
  return [
    `Last deploy ${formatAgo(last.at, now)}`,
    repoLabel(last.repo),
    ...last.tickets.slice(0, 3),
    ...(last.by ? [`by ${last.by}`] : []),
  ].join(" · ");
}

function Production({
  data,
  fetched,
  now,
}: {
  data: EnvironmentsData;
  fetched: Resource<EnvironmentsData>;
  now: number;
}) {
  const age = regionAge([data.sources.aws, data.sources.github], fetched);
  const last = lastDeployLine(data, now);
  return (
    <Card title="Production" end={<DataAge at={age.at} failed={age.failed} />}>
      <div className="environments__summary">
        <StatusMark tone={HEALTH[data.overall]?.tone ?? "neutral"} label={OVERALL[data.overall] ?? OVERALL.unknown} variant="pill" />
        <p className="caption">{syncLine(data)}</p>
        {last !== null && <p className="caption">{last}</p>}
      </div>
      {data.sources.aws.why === "no-aws-credentials" ? (
        <p className="caption">No AWS credentials are set here, so production on AWS is not read.</p>
      ) : (
        data.sources.aws.off && (
          <p className="caption">The API and the website are read once Autopilot's read-only access to production is set up.</p>
        )
      )}
      <DataTable caption="Production" columns={columns(now)} rows={data.services} rowKey={(service) => service.key} />
    </Card>
  );
}

/** "99.95%", and how many days that is of, while the check is new. */
function Uptime({ service }: { service: ServiceRow }) {
  if (service.byHand) return <span className="caption">not tracked</span>;
  if (service.uptime === null) return <span className="caption">Not known</span>;
  const days = service.uptimeDays ?? 7;
  const over =
    days >= 6.95 ? null : days < 1 ? "over less than a day" : `over ${Math.floor(days)} ${Math.floor(days) === 1 ? "day" : "days"}`;
  return (
    <span className="environments__uptime">
      <span>{service.uptime}%</span>
      {over !== null && <span className="caption">{over}</span>}
    </span>
  );
}

function columns(now: number): Column<ServiceRow>[] {
  return [
    {
      key: "service",
      header: "Service",
      cell: (service) => (
        <span className="environments__service">
          <span className="environments__name">{service.name}</span>
          <span className="caption">{service.place}</span>
        </span>
      ),
    },
    { key: "runs-on", header: "Runs on", cell: (service) => service.runsOn },
    {
      key: "state",
      header: "State",
      width: "fill",
      cell: (service) => (
        <span className="environments__state">
          <span>{service.state}</span>
          {service.at !== null && (
            <time className="caption" dateTime={service.at}>
              {formatAgo(service.at, now)}
            </time>
          )}
        </span>
      ),
    },
    {
      key: "commit",
      header: "Commit",
      cell: (service) =>
        service.commit === null ? (
          <span className="caption">–</span>
        ) : (
          <code className="environments__sha">
            <ExternalLink href={service.commitUrl}>{service.commit}</ExternalLink>
          </code>
        ),
    },
    { key: "uptime", header: "Uptime, 7 days", cell: (service) => <Uptime service={service} /> },
    {
      key: "health",
      header: "Health",
      cell: (service) =>
        service.byHand ? (
          <span className="caption">Confirm by hand</span>
        ) : (
          <span className="environments__health">
            <StatusMark tone={HEALTH[service.health]?.tone ?? "neutral"} label={HEALTH[service.health]?.label ?? "Not known"} />
            {service.healthNote !== null && <span className="caption">{service.healthNote}</span>}
          </span>
        ),
    },
  ];
}
