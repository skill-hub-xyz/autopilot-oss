import {
  FINDING_KINDS,
  SEVERITIES,
  STATE_CHOICES,
  compareFindings,
  isOpenState,
  isWithAutopilot,
  needAndSent,
  needsYou,
  type StateChoice,
} from "@autopilot/core/screens";
import { useEffect, useState } from "react";
import { useActions } from "../../api/actions";
import { SignedOutError, mayHaveActed } from "../../api/client";
import { failureWords, mayPassLater } from "../../api/resource";
import type { FindingKind, FindingRow, FindingState, FindingsData, SendFindingsResult, Severity } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataTable, type Column } from "../../components/DataTable";
import { EmptyState } from "../../components/EmptyState";
import { SearchIcon, SecurityIcon } from "../../components/icons";
import { PillSelect } from "../../components/PillSelect";
import { StatusMark } from "../../components/StatusPill";
import { formatAge, plural } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS } from "../../routes";
import {
  baseText,
  kindLabel,
  leadName,
  needsDecision,
  placeText,
  repoNamer,
  severityLabel,
  severityTone,
  stateChoiceLabel,
  stateDetail,
  ticketProgress,
  versionsText,
} from "./labels";
import { NoBaseFixMark, None, SeverityCell, StateMark, inAddress, matches } from "./parts";
import { sendFindings } from "./api";
import { SendBar, SentNotice, sendPlan, type SendStep } from "./SendBar";
import { Trend } from "./Trend";
import { Notice } from "../../components/Notice";
import { runStarts } from "../waits";

/**
 * Which findings the State filter shows: one of its choices, or "open", what needs you and what
 * was sent together, as an address from before the choices asks for it (state=open).
 */
export type StateFilter = StateChoice | "open";

/** What the list is cut down to. Null: every one. */
export interface FindingFilter {
  repo: string | null;
  severity: Severity | null;
  kind: FindingKind | null;
  state: StateFilter;
  words: string;
  /** Only what waits on a decision, as Home's Security card counts it (?need=decision). */
  need?: boolean;
}

/** The list as it opens: what waits on you, in every repository. What was sent to Autopilot is a choice away. */
export const NO_FILTER: FindingFilter = { repo: null, severity: null, kind: null, state: "need", words: "" };

/**
 * The State filter an address asks for. A state from before the choices still shows what it
 * showed: "open" as it was; "new" is what needs you, and "ticket" and "fixing" what was sent.
 */
export function stateInAddress(value: string | null): StateFilter {
  if (value === "open") return "open";
  if (value === "new") return "need";
  if (value === "ticket" || value === "fixing") return "sent";
  return STATE_CHOICES.find((each) => each === value) ?? "need";
}

/** Whether a finding is one a State filter shows. */
export function stateShows(state: StateFilter, row: Pick<FindingRow, "state" | "pull">): boolean {
  if (state === "need") return needsYou(row);
  if (state === "sent") return isWithAutopilot(row);
  if (state === "open") return isOpenState(row.state);
  return state === "all" || row.state === state;
}

const oneOf = <T extends string>(list: readonly T[], value: string | null): T | null => list.find((each) => each === value) ?? null;

/** What is true when the send's answer did not arrive, or the server failed part way. */
export const SOME_MAY_BE_SENT =
  "The answer did not arrive, so some may have been sent. The list shows each finding's ticket: send again what is still without one.";

/** The filter an address asks for, as in /security?severity=critical&repo=example-org/web. */
export function filterInAddress(): FindingFilter {
  return {
    repo: inAddress("repo"),
    severity: oneOf(SEVERITIES, inAddress("severity")),
    kind: oneOf(FINDING_KINDS, inAddress("kind")),
    state: stateInAddress(inAddress("state")),
    words: inAddress("q") ?? "",
    ...(inAddress("need") === "decision" ? { need: true } : {}),
  };
}

/** The filter as the address keeps it: what is as the list opens is left out. */
export function filterForAddress(filter: FindingFilter): Record<string, string | null> {
  return {
    repo: filter.repo,
    severity: filter.severity,
    kind: filter.kind,
    state: filter.state === NO_FILTER.state ? null : filter.state,
    q: filter.words.trim() === "" ? null : filter.words.trim(),
    need: filter.need ? "decision" : null,
  };
}

/** Whether anything but the state cuts the list. */
const othersSet = (filter: FindingFilter): boolean =>
  filter.repo !== null || filter.severity !== null || filter.kind !== null || filter.words.trim() !== "" || filter.need === true;


/** Whether a finding is one the filter shows. The search reads its CVE id and other names first. */
export function findingShown(row: FindingRow, filter: FindingFilter): boolean {
  if (filter.repo !== null && row.repo !== filter.repo) return false;
  if (filter.severity !== null && row.severity !== filter.severity) return false;
  if (filter.kind !== null && row.kind !== filter.kind) return false;
  if (filter.need && !needsDecision(row)) return false;
  if (!stateShows(filter.state, row)) return false;
  return matches(
    filter.words,
    row.cve,
    ...row.names,
    row.title,
    row.package?.name,
    row.base?.image,
    row.repo,
    row.place?.path,
    row.ticket?.key,
    ...row.sources.map((source) => source.name),
  );
}

const ANY = "any";

/** The numbers at the top: what is open now, by how bad it is, and how many are known to be exploited. */
function Totals({ data }: { data: FindingsData }) {
  const { open, exploited } = data.totals;
  const tiles: { label: string; tone: Parameters<typeof StatusMark>[0]["tone"]; value: number }[] = [
    { label: severityLabel("critical"), tone: severityTone("critical"), value: open.critical },
    { label: severityLabel("high"), tone: severityTone("high"), value: open.high },
    { label: severityLabel("medium"), tone: severityTone("medium"), value: open.medium },
    { label: "Low and info", tone: severityTone("low"), value: open.low + open.info },
  ];
  return (
    <section className="sec-totals" aria-label="Open findings now">
      <dl className="sec-tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="sec-tile">
            <dt>
              <StatusMark tone={tile.tone} label={tile.label} />
            </dt>
            <dd className="sec-tile__value">{tile.value}</dd>
          </div>
        ))}
        <div className="sec-tile">
          <dt>
            <StatusMark tone="error" label="Known exploited" />
          </dt>
          <dd className="sec-tile__value">
            {exploited}
            <span className="caption"> on CISA's list</span>
          </dd>
        </div>
      </dl>
    </section>
  );
}

/** The list's tick boxes: which rows are ticked, and what a tick does. */
interface Ticks {
  picked: ReadonlySet<string>;
  /** While the ticked findings are being sent, no box moves. */
  locked: boolean;
  onTick(id: string, on: boolean): void;
  /** Ticks every row shown that can be sent, or unticks them. */
  onAll(on: boolean): void;
}

/** A tick box, with room around it for a thumb. */
function TickBox({ label, checked, mixed = false, disabled, onChange }: { label: string; checked: boolean; mixed?: boolean; disabled: boolean; onChange(on: boolean): void }) {
  return (
    <label className="sec-tick">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        ref={(box) => {
          if (box) box.indeterminate = mixed;
        }}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

/** What the State filter counts beside two of its choices. */
export interface StateCounts {
  need: number;
  sent: number;
}

/**
 * The State filter: one row of choices, every one in sight, with how many need you and how many
 * were sent to Autopilot beside those two. "Needs you and sent" is there only while an address
 * from before the choices asks for it.
 */
export function StateChoices({ value, counts, onChange }: { value: StateFilter; counts: StateCounts; onChange(value: StateFilter): void }) {
  const choices: StateFilter[] = value === "open" ? [...STATE_CHOICES, "open"] : [...STATE_CHOICES];
  const countOf = (choice: StateFilter): number | undefined => (choice === "need" ? counts.need : choice === "sent" ? counts.sent : undefined);
  return (
    <div className="sec-states" role="radiogroup" aria-label="State">
      {choices.map((choice) => {
        const count = countOf(choice);
        return (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={value === choice}
            aria-label={count === undefined ? undefined : `${stateChoiceLabel(choice)}, ${count}`}
            className="sec-state"
            onClick={() => onChange(choice)}
          >
            {stateChoiceLabel(choice)}
            {count !== undefined && <span className="sec-state__count">{count.toLocaleString("en-GB")}</span>}
          </button>
        );
      })}
    </div>
  );
}

/**
 * How many findings need you and how many were sent, of those the other filters show. When the
 * list is cut and nothing else is chosen, the server's counts, made before the cut, say it.
 */
export function stateCounts(data: FindingsData, filter: FindingFilter): StateCounts {
  const server = needAndSent(data.totals);
  if (data.more && server !== null && !othersSet(filter)) return { need: server.needYou, sent: server.sent };
  const others = data.findings.filter((row) => findingShown(row, { ...filter, state: "all" }));
  return { need: others.filter(needsYou).length, sent: others.filter(isWithAutopilot).length };
}

/** What the list says when nothing in it fits. */
function emptyLineOf(filter: FindingFilter): string {
  if (othersSet(filter)) return "No finding fits the filters.";
  switch (filter.state) {
    case "need":
      return "Nothing needs you. What was sent to Autopilot is under Sent to Autopilot.";
    case "sent":
      return "Nothing is with Autopilot now.";
    case "fixed":
      return "Nothing has been fixed yet.";
    case "accepted":
      return "No risk is accepted now.";
    case "dismissed":
      return "Nothing has been dismissed.";
    default:
      return "Nothing is open.";
  }
}

function FindingsTable({
  rows,
  now,
  nameOf,
  loading = false,
  emptyLine,
  ticks,
}: {
  rows: FindingRow[];
  now: number;
  nameOf: (fullName: string) => string;
  loading?: boolean;
  emptyLine: string;
  /** Left out: the list has no tick boxes, as when nothing in it can be sent. */
  ticks?: Ticks;
}) {
  const urgency = (row: FindingRow) => (
    <>
      <SeverityCell severity={row.severity} score={row.score} />
      {row.exploited === true && <span className="sec-exploited">Known exploited</span>}
    </>
  );
  const pack = (row: FindingRow) =>
    row.package === null ? null : (
      <>
        <span className="sec-strong" title={`${row.package.ecosystem}: ${row.package.name}`}>
          {row.package.name}
        </span>
        {versionsText(row.package.found, row.package.fixed) !== null && (
          <span className="caption sec-versions">{versionsText(row.package.found, row.package.fixed)}</span>
        )}
        {/* A CVE in a base image: the base it came in with, and whether a newer build of it fixes it. */}
        {row.base !== undefined && (
          <span className="caption sec-path" title={`In the base image ${baseText(row.base)}`}>
            in {baseText(row.base)}
          </span>
        )}
        {row.base?.fix === "none" && <NoBaseFixMark />}
      </>
    );
  const where = (row: FindingRow) => (
    <>
      <span title={row.repo}>{nameOf(row.repo)}</span>
      {row.place !== null && (
        <span className="caption sec-path" title={placeText(row.place)}>
          {placeText(row.place)}
        </span>
      )}
    </>
  );
  // Each source's name stays whole: a line breaks between two, never inside one.
  const sources = (row: FindingRow) =>
    row.sources.map((source, index) => (
      <span key={source.key} className="sec-source-name">
        {source.name}
        {index < row.sources.length - 1 && ","}
      </span>
    ));
  // A finding sent to Autopilot says how far its ticket is; any other, or one nothing more is known of, its state.
  const state = (row: FindingRow) => {
    const progress = ticketProgress(row);
    return (
      <>
        {progress === null ? (
          <StateMark state={row.state} working={row.ticket?.status === "agent_working"} />
        ) : (
          <StatusMark tone={progress.tone} label={progress.label} pulse={progress.working} />
        )}
        {stateDetail(row) !== null && <span className="caption">{stateDetail(row)}</span>}
        {progress?.next != null && <span className="caption">{progress.next}</span>}
      </>
    );
  };

  const sendable = rows.filter((row) => row.send !== undefined);
  const ticked = ticks ? sendable.filter((row) => ticks.picked.has(row.id)).length : 0;
  const tickColumn: Column<FindingRow>[] = ticks
    ? [
        {
          key: "tick",
          header: (
            <TickBox
              label="Tick every finding shown that can be sent"
              checked={sendable.length > 0 && ticked === sendable.length}
              mixed={ticked > 0 && ticked < sendable.length}
              disabled={ticks.locked || sendable.length === 0}
              onChange={(on) => ticks.onAll(on)}
            />
          ),
          cell: (row) =>
            row.send === undefined ? null : (
              <TickBox
                label={`Tick ${leadName(row) ?? row.title}`}
                checked={ticks.picked.has(row.id)}
                disabled={ticks.locked}
                onChange={(on) => ticks.onTick(row.id, on)}
              />
            ),
        },
      ]
    : [];
  const columns: Column<FindingRow>[] = [
    ...tickColumn,
    { key: "severity", header: "Severity", cell: (row) => <span className="sec-stack">{urgency(row)}</span> },
    {
      key: "finding",
      header: "Finding",
      width: "fill",
      cell: (row) => {
        const lead = leadName(row);
        return (
          <span className="sec-stack sec-row">
            <span className="sec-row__urgency">{urgency(row)}</span>
            <Link className="sec-row__name" href={pathTo(PATHS.finding, { id: row.id })}>
              {lead ?? row.title}
            </Link>
            <span className="caption sec-row__title" title={row.title}>
              {lead === null ? kindLabel(row.kind) : `${kindLabel(row.kind)} · ${row.title}`}
            </span>
            {/* On a narrow screen the columns that no longer fit are said here, under the title. */}
            {row.package !== null && <span className="sec-row__more sec-row__package">{pack(row)}</span>}
            <span className="sec-row__more sec-row__where">{where(row)}</span>
            <span className="sec-row__more sec-row__state">
              {state(row)}
            </span>
            {/* The age goes with the last name, so no line starts with the dot between them. */}
            <span className="caption sec-row__more sec-row__sources">
              {row.sources.length === 0 ? (
                <span>{formatAge(row.firstSeenAt, now)} old</span>
              ) : (
                <>
                  <span>Reported by</span>
                  {row.sources.map((source, index) => (
                    <span key={source.key} className="sec-source-name">
                      {source.name}
                      {index < row.sources.length - 1 ? "," : ` · ${formatAge(row.firstSeenAt, now)} old`}
                    </span>
                  ))}
                </>
              )}
            </span>
          </span>
        );
      },
    },
    {
      key: "package",
      header: "Package",
      cell: (row) => (row.package === null ? <None what="No package" /> : <span className="sec-stack sec-cut">{pack(row)}</span>),
    },
    { key: "where", header: "Where", cell: (row) => <span className="sec-stack sec-cut">{where(row)}</span> },
    { key: "sources", header: "Reported by", cell: (row) => <span className="sec-sources">{sources(row)}</span> },
    { key: "age", header: "Age", cell: (row) => formatAge(row.firstSeenAt, now) },
    { key: "state", header: "State", cell: (row) => <span className="sec-stack">{state(row)}</span> },
  ];
  return (
    <DataTable
      caption="Findings, most urgent first"
      columns={columns}
      rows={rows}
      rowKey={(row) => row.id}
      rowLink={(row) => pathTo(PATHS.finding, { id: row.id })}
      emptyLine={emptyLine}
      skeletonRows={loading ? 6 : 0}
    />
  );
}

/** The Findings tab while its first answer is on the way. */
export function FindingsSkeleton({ now }: { now: number }) {
  return (
    <Card title="Findings">
      <div className="sec-table sec-findings">
        <FindingsTable rows={[]} now={now} nameOf={(name) => name} loading emptyLine="" />
      </div>
    </Card>
  );
}

/**
 * The Findings tab: every repository's findings in one list, most urgent first. Over it, what
 * is open now and how that has moved; then the filters, which cut the list down and nothing else.
 */
export function Findings({
  data,
  now,
  repos,
  filter,
  onFilter,
  onRepositories,
}: {
  data: FindingsData;
  now: number;
  /** Every repository Autopilot can see, by full name: the filter offers each, with findings or not. */
  repos: readonly string[];
  filter: FindingFilter;
  onFilter(filter: FindingFilter): void;
  /** Opens the Repositories tab, where a scan is started. */
  onRepositories(): void;
}) {
  const names = [...new Set([...repos, ...data.findings.map((row) => row.repo)])].sort((a, b) => a.localeCompare(b));
  const nameOf = repoNamer(names);
  const set = (part: Partial<FindingFilter>) => onFilter({ ...filter, ...part });
  const rows = data.findings.filter((row) => findingShown(row, filter)).sort(compareFindings);

  // The findings ticked to send to Autopilot. Kept here only: not in the address.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [step, setStep] = useState<SendStep>("ticked");
  const [told, setTold] = useState<SendFindingsResult | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const actions = useActions();
  const sending = step === "sending";
  // A ticked finding is never sent unseen: one a filter or the search hides, or that can no
  // longer be sent, is unticked. Nothing moves while the ticked ones are on their way.
  const canTick = rows.filter((row) => row.send !== undefined).map((row) => row.id);
  const tickable = canTick.join(" ");
  useEffect(() => {
    if (sending) return;
    const shown = new Set(tickable.split(" "));
    setPicked((was) => {
      const kept = [...was].filter((id) => shown.has(id));
      return kept.length === was.size ? was : new Set(kept);
    });
  }, [tickable, sending]);
  useEffect(() => {
    if (picked.size === 0 && step === "asking") setStep("ticked");
  }, [picked.size, step]);
  const parts = sendPlan(data.findings, picked);
  const ticks: Ticks = {
    picked,
    locked: sending,
    onTick: (id, on) => {
      setPicked((was) => {
        const next = new Set(was);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      });
      setStep("ticked");
    },
    onAll: (on) => {
      setPicked(on ? new Set(canTick) : new Set());
      setStep("ticked");
    },
  };
  const send = () => {
    setStep("sending");
    setFailed(null);
    setTold(null);
    sendFindings([...picked]).then(
      (result) => {
        // The list is read again by itself once the server has answered: each row shows its ticket.
        setPicked(new Set());
        setStep("ticked");
        setTold(result);
        const at = Date.now();
        for (const part of result.repos) if (part.outcome === "sent" && part.ticket) actions.wait(runStarts(part.ticket.key, { since: at }));
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setStep("asking");
        // A refusal did nothing. An answer that never came, or a server that failed part way, may
        // have made and started some tickets: the list is read again, so each row shows its ticket
        // and a ticked one that has one now unticks itself. Sending again names the same tickets.
        if (!mayPassLater(cause)) {
          setFailed(`Nothing was sent. ${failureWords(cause)}`);
          return;
        }
        setFailed(SOME_MAY_BE_SENT);
        mayHaveActed();
      },
    );
  };

  if (data.findings.length === 0) {
    return (
      <div className="card">
        <div className="card__body">
          {data.lastScanAt === null ? (
            <EmptyState
              icon={<SecurityIcon />}
              line="No scan has run yet"
              detail="Scan a repository to see what is in it. A schedule is set in Settings, under Security."
              action={
                <Button variant="tertiary" onClick={onRepositories}>
                  Open Repositories
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<SecurityIcon />}
              line="Nothing found"
              detail={`The scans have found nothing in any repository. The newest finished ${formatAge(data.lastScanAt, now)} ago.`}
            />
          )}
        </div>
      </div>
    );
  }

  const counts = stateCounts(data, filter);
  // Tick boxes only where a row shown can be sent: the list of what was sent to Autopilot has none.
  const withTicks = rows.some((row) => row.send !== undefined);
  return (
    <>
      <div className="sec-overview">
        <Totals data={data} />
        <Trend points={data.trend} />
      </div>
      <div className="sec-filters">
        <label className="sec-search">
          <SearchIcon />
          <span className="visually-hidden">Search by CVE id, package or title</span>
          <input
            type="search"
            className="sec-search__input"
            placeholder="Search by CVE id, package or title"
            value={filter.words}
            onChange={(event) => set({ words: event.target.value })}
          />
        </label>
        <PillSelect
          label="Repository"
          value={filter.repo ?? ANY}
          options={[
            { value: ANY, label: "All repositories" },
            // A repository the address names that is not one of them still shows as what is picked.
            ...[...new Set([...names, ...(filter.repo === null ? [] : [filter.repo])])].map((name) => ({ value: name, label: nameOf(name) })),
          ]}
          onChange={(value) => set({ repo: value === ANY ? null : value })}
        />
        <PillSelect
          label="Severity"
          value={filter.severity ?? ANY}
          options={[{ value: ANY, label: "All severities" }, ...SEVERITIES.map((each) => ({ value: each, label: severityLabel(each) }))]}
          onChange={(value) => set({ severity: SEVERITIES.find((each) => each === value) ?? null })}
        />
        <PillSelect
          label="Kind"
          value={filter.kind ?? ANY}
          options={[{ value: ANY, label: "All kinds" }, ...FINDING_KINDS.map((each) => ({ value: each, label: kindLabel(each) }))]}
          onChange={(value) => set({ kind: FINDING_KINDS.find((each) => each === value) ?? null })}
        />
        {filter.need && (
          <Button variant="secondary" size="compact" aria-label="Show more than what needs a decision" onClick={() => set({ need: false })}>
            Needs a decision ×
          </Button>
        )}
        {/* The State choice stays as picked: it is in sight, over the list. */}
        {othersSet(filter) && (
          <Button variant="ghost" size="compact" onClick={() => onFilter({ ...NO_FILTER, state: filter.state })}>
            Clear filters
          </Button>
        )}
      </div>
      {told !== null && <SentNotice result={told} onDismiss={() => setTold(null)} />}
      <Card title="Findings" end={<StateChoices value={filter.state} counts={counts} onChange={(state) => set({ state })} />}>
        <div className={withTicks ? "sec-table sec-findings sec-findings--ticks" : "sec-table sec-findings"}>
          <FindingsTable rows={rows} now={now} nameOf={nameOf} {...(withTicks ? { ticks } : {})} emptyLine={emptyLineOf(filter)} />
          {data.more && (
            <p className="caption sec-note">There are more findings than are listed: the most urgent are shown.</p>
          )}
        </div>
      </Card>
      {picked.size > 0 && (
        <div className="sec-send-dock">
          {failed !== null && step === "asking" && (
            <Notice
              action={
                <Button variant="ghost" size="compact" onClick={() => setFailed(null)}>
                  Dismiss
                </Button>
              }
            >
              {failed}
            </Notice>
          )}
          <SendBar
            picked={picked.size}
            parts={parts}
            step={step}
            onAsk={() => setStep("asking")}
            onSend={send}
            onCancel={() => {
              setFailed(null);
              setStep("ticked");
            }}
            onClear={() => setPicked(new Set())}
          />
        </div>
      )}
    </>
  );
}
