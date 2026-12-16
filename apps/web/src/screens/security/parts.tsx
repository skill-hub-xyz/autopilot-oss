import { isUrgent } from "@autopilot/core/screens";
import type { ReactNode } from "react";
import type { Resource, ResourceCache } from "../../api/resource";
import type { FindingRow, FindingState, FindingsData, Severity, ShellData } from "../../api/types";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, SecurityIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { FINDINGS_KEY, SECURITY_REPOS_KEY, SHELL_KEY, isNotThere, type NotThere } from "./api";
import { NO_BASE_FIX, scoreText, severityLabel, severityTone, stateLabel, stateTone } from "./labels";

/** Pieces Security's screens share. */

/** How bad a finding is: a tag in the severity's colour, with the word. */
export function SeverityMark({ severity }: { severity: Severity }) {
  return <StatusMark variant="pill" tone={severityTone(severity)} label={severityLabel(severity)} />;
}

/** The severity and, beside it, the CVSS score it comes with. */
export function SeverityCell({ severity, score }: { severity: Severity; score: number | null }) {
  return (
    <span className="sec-severity">
      <SeverityMark severity={severity} />
      {score !== null && (
        <span className="sec-score">
          <span className="visually-hidden">CVSS </span>
          {scoreText(score)}
        </span>
      )}
    </span>
  );
}

/** Where a finding stands, as a dot and a word. The dot pulses while Autopilot works on its ticket. */
export function StateMark({ state, working = false }: { state: FindingState; working?: boolean }) {
  return <StatusMark tone={stateTone(state)} label={stateLabel(state)} pulse={working} />;
}

/** A vulnerability on CISA's list of the ones known to be exploited. */
export function ExploitedMark() {
  return <StatusMark variant="pill" tone="error" label="Known exploited" />;
}

/** A CVE in a base image that no newer build of that base fixes yet: a person can accept the risk or move to another base. */
export function NoBaseFixMark({ variant = "dot" }: { variant?: "dot" | "pill" }) {
  return <StatusMark variant={variant} tone="neutral" label={NO_BASE_FIX} />;
}

/** What Security shows on a server that does not have it: it is older than this page. */
export function NotThereYet() {
  return (
    <div className="card">
      <div className="card__body">
        <EmptyState
          role="status"
          icon={<SecurityIcon />}
          line="Security is not there yet"
          detail="This Autopilot's server is older than this page and has no Security. It comes with the server's next deploy; nothing else is affected."
        />
      </div>
    </div>
  );
}

/**
 * What a region shows around its data: `skeleton` until the first answer, the failure with
 * Retry when nothing came, "not there yet" on a server without Security, and the last answer
 * with the failure beside it when a refresh failed.
 */
export function Loaded<T>({
  resource,
  what,
  skeleton,
  children,
}: {
  resource: Resource<T | NotThere>;
  /** "the findings": said when they could not be loaded. */
  what: string;
  skeleton: ReactNode;
  children: (data: T) => ReactNode;
}) {
  const { data, error, reload } = resource;
  if (data === null) {
    if (error === null) return <>{skeleton}</>;
    return (
      <div className="card">
        <div className="card__body">
          <EmptyState
            role="alert"
            icon={<AlertIcon />}
            line="The request failed"
            detail={`${what[0]?.toUpperCase() ?? ""}${what.slice(1)} could not be loaded. ${error}`}
            action={
              <Button variant="tertiary" onClick={reload}>
                Retry
              </Button>
            }
          />
        </div>
      </div>
    );
  }
  if (isNotThere(data)) return <NotThereYet />;
  return (
    <>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing what was loaded before.
        </Notice>
      )}
      {children(data)}
    </>
  );
}

/** Whether a finding counts for the sidebar: critical or high, and waiting on a person. */
const urgent = (row: Pick<FindingRow, "state" | "severity" | "pull"> | null): number => (row !== null && isUrgent(row) ? 1 : 0);

/**
 * A finding changed: what the app keeps of the list, of the repositories and of the frame is
 * brought in line, so the list and the sidebar's count say the same as the finding's page at
 * once, and each is asked for again the next time it is shown.
 */
export function findingChanged(cache: ResourceCache | null, before: FindingRow | null, after: FindingRow): void {
  if (cache === null) return;
  const list = cache.get(FINDINGS_KEY);
  if (list !== undefined && !isNotThere(list.data)) {
    const data = list.data as FindingsData;
    const findings = data.findings.map((row) => (row.id === after.id ? { ...row, ...rowOf(after) } : row));
    // Put back as old: the list shows the change now, and asks the server again when it is next looked at.
    cache.put(FINDINGS_KEY, { ...data, findings }, 0);
  }
  const repos = cache.get(SECURITY_REPOS_KEY);
  if (repos !== undefined) cache.put(SECURITY_REPOS_KEY, repos.data, 0);
  const shell = cache.get(SHELL_KEY);
  const change = urgent(after) - urgent(before);
  if (shell !== undefined && change !== 0) {
    const data = shell.data as ShellData;
    const count = Math.max(0, (data.counts.security ?? 0) + change);
    const { security: _was, ...others } = data.counts;
    cache.put(SHELL_KEY, { ...data, counts: count === 0 ? others : { ...others, security: count } }, shell.at);
  }
}

/** What the list keeps of a finding: its page's extras are left out. */
export function rowOf(finding: FindingRow): FindingRow {
  return {
    id: finding.id,
    kind: finding.kind,
    severity: finding.severity,
    state: finding.state,
    title: finding.title,
    cve: finding.cve,
    names: finding.names,
    score: finding.score,
    exploited: finding.exploited,
    package: finding.package,
    repo: finding.repo,
    place: finding.place,
    sources: finding.sources,
    firstSeenAt: finding.firstSeenAt,
    lastSeenAt: finding.lastSeenAt,
    stateAt: finding.stateAt,
    ticket: finding.ticket,
    pull: finding.pull,
    acceptedUntil: finding.acceptedUntil,
    ...(finding.base !== undefined ? { base: finding.base } : {}),
  };
}

/** Words of a search, matched against several texts, case aside. */
export function matches(words: string, ...texts: (string | null | undefined)[]): boolean {
  const wanted = words.trim().toLowerCase();
  if (wanted === "") return true;
  return texts.some((text) => text?.toLowerCase().includes(wanted) === true);
}

/** A dash where a cell has nothing to say, with what it stands for said to a screen reader. */
export function None({ what }: { what: string }) {
  return (
    <span className="sec-none">
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">{what}</span>
    </span>
  );
}

/** What the address asks for, such as the tab in /security?tab=repositories. Null: nothing. */
export function inAddress(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name);
}

/**
 * Keeps a choice in the address, so a reload, a shared link, or Back from a finding's page
 * shows the list as it was left. Null takes it out. The rest of the address stays.
 */
export function putInAddress(changes: Record<string, string | null>): void {
  const params = new URLSearchParams(window.location.search);
  for (const [name, value] of Object.entries(changes)) {
    if (value === null || value === "") params.delete(name);
    else params.set(name, value);
  }
  const query = params.toString();
  const { pathname, hash } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}${query === "" ? "" : `?${query}`}${hash}`);
}
