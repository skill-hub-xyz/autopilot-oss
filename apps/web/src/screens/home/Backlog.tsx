import { useState } from "react";
import { canStart } from "@autopilot/core/screens";
import type { BacklogRow, Readiness, Summary } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { RepoChip } from "../../components/Chip";
import { DataTable } from "../../components/DataTable";
import type { Column } from "../../components/DataTable";
import { ExternalLink } from "../../components/ExternalLink";
import { PillSelect, type PillOption } from "../../components/PillSelect";
import { plural } from "../../lib/format";
import { startNote } from "../../lib/labels";
import { SendLink } from "../send/SendControl";

/** Ready tickets first, then those that need input, then the rest. */
const ORDER: readonly Readiness[] = ["ready", "needs_input", "not_suitable"];
const rank = (readiness: Readiness) => {
  const index = ORDER.indexOf(readiness);
  return index === -1 ? ORDER.length : index;
};

/** Linear's priorities, as Linear names them. 0 is none. */
export const PRIORITY_NAMES: Readonly<Record<number, string>> = {
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
  0: "No priority",
};

/** The filters' values: anyone or any priority, nobody, one person, one priority. */
const ANY = "any";
const NOBODY = "none";
const personValue = (name: string) => `person:${name}`;

const PRIORITY_OPTIONS: readonly PillOption[] = [
  { value: ANY, label: "Any priority" },
  ...[1, 2, 3, 4, 0].map((priority) => ({ value: String(priority), label: PRIORITY_NAMES[priority]! })),
];

/** The people the backlog's tickets are assigned to, by name, each once. */
function assigneeOptions(rows: readonly BacklogRow[]): PillOption[] {
  const people = [...new Set(rows.flatMap((row) => (row.assignee ? [row.assignee] : [])))].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );
  return [
    { value: ANY, label: "Anyone" },
    { value: NOBODY, label: "Unassigned" },
    ...people.map((name) => ({ value: personValue(name), label: name })),
  ];
}

/** Whether a row passes the filters. */
export function matches(row: BacklogRow, assignee: string, priority: string): boolean {
  const who = row.assignee ?? null;
  const person = assignee === ANY || (assignee === NOBODY ? who === null : who !== null && assignee === personValue(who));
  return person && (priority === ANY || row.priority === Number(priority));
}

/** Start on a ticket a session can take. One it cannot take has no button: its note says why. */
function Action({ row }: { row: BacklogRow }) {
  return canStart(row) ? <SendLink ticketKey={row.key} /> : null;
}

function columns(): Column<BacklogRow>[] {
  return [
    {
      key: "ticket",
      header: "Ticket",
      width: "fill",
      // Its priority and who has it, beside the key: what the filters choose by. Columns of
      // their own would push Start off the card.
      cell: (row) => (
        <span className="backlog__ticket">
          <span className="backlog__key-line">
            <span className="home__ticket-key">
              <ExternalLink href={row.url}>{row.key}</ExternalLink>
            </span>
            <span className="backlog__meta">
              {PRIORITY_NAMES[row.priority] ?? PRIORITY_NAMES[0]} · {row.assignee ?? "Unassigned"}
            </span>
          </span>
          <span className="backlog__title" title={row.title}>
            {row.title}
          </span>
        </span>
      ),
    },
    { key: "repo", header: "Repo", cell: (row) => <RepoChip repo={row.repo} /> },
    {
      key: "before",
      header: "Before it starts",
      cell: (row) => <span className="backlog__why">{startNote(row)}</span>,
    },
    { key: "action", header: "Action", cell: (row) => <Action row={row} /> },
  ];
}

/**
 * The team's open tickets that are not with Autopilot, scored. Every ticket a session can take
 * has Start, the ones that lack details too: Claude asks for what it needs on the session page.
 * A ticket a session cannot take says why, and has no button. Two filters narrow the list: who
 * the ticket is assigned to, and its priority in Linear.
 */
export function Backlog({
  backlog,
  summary,
}: {
  backlog: BacklogRow[] | undefined;
  summary: Summary | undefined;
}) {
  const [assignee, setAssignee] = useState(ANY);
  const [priority, setPriority] = useState(ANY);
  if (backlog === undefined) {
    return (
      <Card title="Backlog">
        <p className="caption">Linear's open tickets could not be read. Home asks again every minute.</p>
      </Card>
    );
  }
  const rows = backlog
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row.readiness) - rank(b.row.readiness) || a.index - b.index)
    .map(({ row }) => row);
  const startable = rows.filter((row) => canStart(row)).length;
  const filtering = assignee !== ANY || priority !== ANY;
  const shown = rows.filter((row) => matches(row, assignee, priority));
  return (
    <Card
      title="Backlog"
      end={
        <p className="caption">
          Scored for Autopilot · {plural(rows.length, "ticket")} without the label · {startable} can start
          {summary?.more === true && " · the most recently changed"}
        </p>
      }
    >
      {rows.length > 0 && (
        <div className="backlog__filters" role="group" aria-label="Filter the backlog">
          <PillSelect label="Assignee" value={assignee} options={assigneeOptions(rows)} onChange={setAssignee} />
          <PillSelect label="Priority" value={priority} options={PRIORITY_OPTIONS} onChange={setPriority} />
          {filtering && (
            <>
              <span className="caption" role="status">
                {shown.length} of {plural(rows.length, "ticket")}
              </span>
              <Button
                variant="ghost"
                size="compact"
                onClick={() => {
                  setAssignee(ANY);
                  setPriority(ANY);
                }}
              >
                Clear filters
              </Button>
            </>
          )}
        </div>
      )}
      <div className="home__table">
        <DataTable
          caption="Backlog"
          columns={columns()}
          rows={shown}
          rowKey={(row) => row.key}
          emptyLine={filtering ? "No ticket matches these filters." : "Every open ticket is with Autopilot."}
        />
      </div>
      {rows.length > 0 && (
        <p className="caption">A ticket that is unclear still starts: Claude asks you what it needs, on its session page.</p>
      )}
    </Card>
  );
}
