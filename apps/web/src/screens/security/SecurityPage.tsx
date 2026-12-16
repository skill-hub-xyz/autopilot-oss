import { SEVERITIES, needAndSent } from "@autopilot/core/screens";
import { useEffect, useId, useRef, useState } from "react";
import { useResource } from "../../api/resource";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { RefreshIcon } from "../../components/icons";
import { PageHeader } from "../../components/PageHeader";
import { Tabs, tabPanelId } from "../../components/Tabs";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { Params } from "../../lib/router";
import { FINDINGS_KEY, SECURITY_REPOS_KEY, getFindings, getSecurityRepos, isNotThere } from "./api";
import { Findings, FindingsSkeleton, NO_FILTER, filterForAddress, filterInAddress, type FindingFilter } from "./Findings";
import { Loaded, inAddress, putInAddress } from "./parts";
import { Repositories, RepositoriesSkeleton } from "./Repositories";
import "./security.css";

export type TabKey = "findings" | "repositories";

/** How often a tab asks again while it is looked at, and how often while a scan is going. */
export const REFRESH_MS = 60_000;
export const SCAN_REFRESH_MS = 5_000;

const tabInAddress = (): TabKey => (inAddress("tab") === "repositories" ? "repositories" : "findings");

/**
 * Security: what the scans found in every repository Autopilot can see, in one list, and the
 * repositories with their scans. A finding opens its own page. What is chosen (the tab, the
 * filters) is kept in the address, so Back from a finding shows the list as it was left.
 */
export function SecurityPage(_props: { params: Params }) {
  const now = useNow();
  const idBase = useId();
  const [tab, setTab] = useState<TabKey>(tabInAddress);
  const [filter, setFilter] = useState<FindingFilter>(filterInAddress);
  // A scan under way is looked at often; once none is, the findings are read again.
  const [scanning, setScanning] = useState(false);

  const findings = useResource(FINDINGS_KEY, getFindings, { refreshMs: REFRESH_MS });
  const repos = useResource(SECURITY_REPOS_KEY, getSecurityRepos, { refreshMs: scanning ? SCAN_REFRESH_MS : REFRESH_MS });
  const shown = tab === "findings" ? findings : repos;

  const found = findings.data !== null && !isNotThere(findings.data) ? findings.data : null;
  const listed = repos.data !== null && !isNotThere(repos.data) ? repos.data : null;
  const going = listed?.repos.some((repo) => repo.scanning !== null) ?? false;
  const reloadFindings = findings.reload;
  const was = useRef(false);
  useEffect(() => {
    setScanning(going);
    if (was.current && !going) reloadFindings();
    was.current = going;
  }, [going, reloadFindings]);

  const pick = (key: TabKey) => {
    setTab(key);
    putInAddress({ tab: key === "findings" ? null : key });
  };
  const cut = (next: FindingFilter) => {
    setFilter(next);
    putInAddress(filterForAddress(next));
  };
  const seeFindings = (repo: string) => {
    const next = { ...NO_FILTER, repo };
    setFilter(next);
    setTab("findings");
    putInAddress({ tab: null, ...filterForAddress(next) });
    window.scrollTo(0, 0);
  };

  // The tab counts what the list opens on: what needs you. A server from before it says only what is open.
  const need = found === null ? undefined : (needAndSent(found.totals)?.needYou ?? SEVERITIES.reduce((sum, severity) => sum + found.totals.open[severity], 0));
  const tabs = [
    need === undefined ? { key: "findings" as const, label: "Findings" } : { key: "findings" as const, label: "Findings", count: need },
    listed === null
      ? { key: "repositories" as const, label: "Repositories" }
      : { key: "repositories" as const, label: "Repositories", count: listed.repos.length },
  ];
  const generatedAt = shown.data !== null && !isNotThere(shown.data) ? shown.data.generatedAt : null;

  return (
    <>
      <PageHeader
        title="Security"
        meta={
          <p className="caption">
            {found !== null && found.lastScanAt !== null && <>Last scan {formatAgo(found.lastScanAt, now)} · </>}
            <DataAge at={generatedAt} failed={shown.error !== null} />
          </p>
        }
      >
        <Button
          variant="tertiary"
          icon={<RefreshIcon />}
          disabled={shown.loading}
          onClick={() => {
            findings.reload();
            repos.reload();
          }}
        >
          {shown.loading ? "Refreshing" : "Refresh"}
        </Button>
      </PageHeader>
      <div className="security">
        <Tabs label="Security" idBase={idBase} tabs={tabs} selected={tab} onSelect={pick} />
        <div role="tabpanel" id={tabPanelId(idBase, tab)} aria-labelledby={`${idBase}-tab-${tab}`} className="sec-panel">
          {tab === "findings" ? (
            <Loaded resource={findings} what="the findings" skeleton={<FindingsSkeleton now={now} />}>
              {(data) => (
                <Findings
                  data={data}
                  now={now}
                  repos={listed?.repos.map((repo) => repo.fullName) ?? []}
                  filter={filter}
                  onFilter={cut}
                  onRepositories={() => pick("repositories")}
                />
              )}
            </Loaded>
          ) : (
            <Loaded resource={repos} what="the repositories" skeleton={<RepositoriesSkeleton now={now} />}>
              {(data) => <Repositories data={data} now={now} onFindings={seeFindings} />}
            </Loaded>
          )}
        </div>
      </div>
    </>
  );
}
