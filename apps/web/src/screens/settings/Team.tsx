import type { ReactNode } from "react";
import { useResource } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import { costWords, shareWords, type MoneyNumber, type PersonNumbers } from "@autopilot/core/screens";
import type { MembersAccess, TeamData, TeamPerson } from "../../api/types";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { AlertIcon, PersonIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { formatAgo, plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { roleLabel } from "../../lib/labels";
import { whenWords } from "../runners/PlanLimitCard";
import { LinearAccount, takenBy } from "./LinearAccount";
import { TEAM_KEY, getTeam, isNotThere } from "./team-api";
import "./team.css";

/**
 * Settings, Team, for admins: everyone who may sign in, with their role from GitHub, their
 * Linear account and when they last signed in. Roles are changed in GitHub only. Autopilot
 * matches each Linear account by itself; an admin changes one here, and the people without one
 * come first, each with why. While Autopilot cannot read the organization's members, one line says
 * so and what to press in GitHub.
 */
export function Team() {
  const { data, at, loading, error, reload } = useResource(TEAM_KEY, getTeam);
  const intro = (team: TeamData | null) => (
    <div className="settings__intro">
      <p className="settings__lead">
        {team === null
          ? "Who may use Autopilot, and each person's role and Linear account."
          : team.members.state === "granted"
            ? `Everyone in ${team.org} on GitHub can sign in. The organization's owners are admins; everyone else is a member. Roles come from GitHub, so they are changed there.`
            : `Everyone in ${team.org} on GitHub can sign in once Autopilot can see its members. The organization's owners are admins; everyone else is a member. Roles come from GitHub, so they are changed there.`}
      </p>
      <div className="settings__meta">
        <DataAge at={team?.generatedAt ?? at} failed={error !== null} />
        <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
          {loading ? "Refreshing" : "Refresh"}
        </Button>
      </div>
    </div>
  );

  if (data === null) {
    return (
      <div className="settings__section">
        {intro(null)}
        {error === null ? (
          <div className="team" aria-busy="true" aria-label="Reading the team">
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
            <span className="skeleton" aria-hidden="true" />
          </div>
        ) : (
          <div className="card">
            <div className="card__body">
              <EmptyState
                role="alert"
                icon={<AlertIcon />}
                line="The request failed"
                detail={`The team could not be read. ${error}`}
                action={
                  <Button variant="tertiary" onClick={reload}>
                    Retry
                  </Button>
                }
              />
            </div>
          </div>
        )}
      </div>
    );
  }
  if (isNotThere(data)) {
    return (
      <div className="settings__section">
        {intro(null)}
        <div className="card">
          <div className="card__body">
            <EmptyState
              role="status"
              icon={<PersonIcon />}
              line="Team is not there yet"
              detail="This Autopilot's server is older than this page and has no Team. It comes with the server's next deploy; nothing else is affected."
            />
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="settings__section">
      {intro(data)}
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing the team as it was read.
        </Notice>
      )}
      {data.members.state !== "granted" && <MembersLine members={data.members} org={data.org} />}
      <People team={data} />
    </div>
  );
}

/**
 * The one line for an App that cannot read the organization's members: only the accounts set at
 * install sign in, and what to press in GitHub to let the team in.
 */
export function MembersLine({ members, org }: { members: Exclude<MembersAccess, { state: "granted" }>; org: string }) {
  const asked = members.state === "not-approved";
  return (
    <section className="team-callout" aria-label="Who can sign in">
      <span className="team-callout__icon">
        <AlertIcon />
      </span>
      <p className="team-callout__line">
        {asked
          ? `Only the accounts set at install can sign in until ${org} lets Autopilot's GitHub App see its members. On the App's installation in GitHub, press Review request, then Accept new permissions.`
          : `Only the accounts set at install can sign in: Autopilot's GitHub App does not ask to see ${org}'s members. In the App's permissions in GitHub, set Members to Read-only, save, and accept it on the installation.`}
      </p>
      <ExternalLink href={members.url}>{asked ? "Open the installation in GitHub" : "Open the App's permissions in GitHub"}</ExternalLink>
    </section>
  );
}

/** The people without a Linear account first, so an admin sees who to link; otherwise as the server sent them. */
const unlinkedFirst = (people: readonly TeamPerson[]) => [...people.filter((one) => one.linear === null), ...people.filter((one) => one.linear !== null)];

function People({ team }: { team: TeamData }) {
  const me = useSignedIn()?.login ?? "";
  const now = useNow();
  const admins = team.people.filter((one) => one.role === "admin").length;
  const taken = takenBy(team.people);
  const emails = team.emails;
  // Each person's plan, money, open tickets and runs (Team, step 4): left out by a server that could not read them.
  const numbers = team.numbers ?? null;
  return (
    <section className="team" aria-labelledby="team-people-title">
      <div className="team__head">
        <h2 className="team__title" id="team-people-title">
          People
        </h2>
        <span className="caption">
          {plural(team.people.length, "person", "people")} · {plural(admins, "admin")}
        </span>
        <span className="team__roles">
          <ExternalLink href={team.rolesUrl}>Change roles in GitHub</ExternalLink>
        </span>
      </div>
      {team.linear.people === null && (
        <p className="caption team__note">Linear could not be read just now, so Linear accounts cannot be changed. Refresh to try again.</p>
      )}
      {emails?.state === "not-asked" && (
        <p className="caption team__note" role="note">
          Linear accounts are matched by name and public email only: Autopilot's GitHub App cannot read people's verified emails. In the App's
          permissions in GitHub, set Email addresses to Read-only.{" "}
          {emails.url !== null && <ExternalLink href={emails.url}>Open the App's permissions in GitHub</ExternalLink>}
        </p>
      )}
      <div className="team__columns" aria-hidden="true" data-numbers={numbers ? "" : undefined}>
        <span>Person</span>
        <span>Role</span>
        <span>Linear account</span>
        {numbers && (
          <>
            <span data-part="plan">Plan this week</span>
            <span data-part="cost">Cost this month</span>
            <span data-part="open">Open tickets</span>
            <span data-part="runs">Runs this week</span>
          </>
        )}
        <span>Last signed in</span>
      </div>
      <ul className="team__people">
        {unlinkedFirst(team.people).map((person) => (
          <li key={person.id} className="person-row" data-numbers={numbers ? "" : undefined}>
            <PersonCell person={person} you={person.login === me} />
            <Cell label="Role" part="role">
              <span className="person-row__value">{roleLabel(person.role)}</span>
              {person.setAtInstall && <span className="caption">Set at install</span>}
            </Cell>
            <Cell label="Linear account" part="linear">
              <LinearAccount person={person} choices={team.linear} me={me} own={person.login === me} canChange taken={taken} />
            </Cell>
            {numbers && <NumberCells numbers={numbers[String(person.id)] ?? null} now={now} />}
            <Cell label="Last signed in" part="signed">
              <span className="person-row__value">{person.lastSignedInAt === null ? "Never" : formatAgo(person.lastSignedInAt, now)}</span>
            </Cell>
          </li>
        ))}
      </ul>
      {team.readAt !== null && (
        <p className="caption team__note">
          Read from {team.org} on GitHub {formatAgo(team.readAt, now)}. Someone removed there loses access within a few minutes.
        </p>
      )}
    </section>
  );
}

export function PersonCell({ person, you }: { person: TeamPerson; you: boolean }) {
  return (
    <div className="person-row__who">
      <Avatar name={person.name ?? person.login} src={person.avatarUrl} />
      <div className="person-row__names">
        <span className="person-row__name">
          {person.name ?? person.login}
          {you && <span className="person-row__you">You</span>}
        </span>
        {person.name !== null && <span className="caption">{person.login}</span>}
      </div>
    </div>
  );
}

/** "$12.40", "at least $12.40" when some runs did not say; null when nothing was said. */
function moneyWords(money: MoneyNumber | null): string | null {
  if (money === null || money.costUsd === null) return null;
  return `${money.missing > 0 ? "at least " : ""}${costWords(money.costUsd)}`;
}

/**
 * A person's numbers, for an admin: the plan their runs use this week (its share and reset, or
 * that they have no token of their own), what their own plan cost this month (an API key's
 * money; a Claude plan is not charged by the token, so its status), their open tickets in
 * Linear and the runs of the tickets they sent in the last seven days.
 */
function NumberCells({ numbers, now }: { numbers: PersonNumbers | null; now: number }) {
  if (numbers === null) {
    return (
      <>
        {(["plan", "cost", "open", "runs"] as const).map((part) => (
          <Cell key={part} label={NUMBER_LABELS[part]} part={part}>
            <span className="caption">Not read</span>
          </Cell>
        ))}
      </>
    );
  }
  const { plan, kind, week, month } = numbers;
  const codex = moneyWords(month.codex);
  const claude = moneyWords(month.claude);
  return (
    <>
      <Cell label={NUMBER_LABELS.plan} part="plan">
        {plan === "none" ? (
          <span className="caption">No token of their own</span>
        ) : kind === "api_key" ? (
          <>
            <span className="person-row__value">API key</span>
            <span className="caption">{plan === "shared" ? "The shared token" : "Their own"}</span>
          </>
        ) : week === null || week.share === null ? (
          <>
            <span className="person-row__value">Not read yet</span>
            <span className="caption">{plan === "shared" ? "The shared token" : "Their own plan"}</span>
          </>
        ) : (
          <>
            <span className="person-row__value">{week.resetSince ? "Reset" : `${shareWords(week.share)} used`}</span>
            <span className="caption">
              {plan === "shared" ? "Shared · " : ""}
              {week.resetsAt === null ? "reset not given" : week.resetSince ? "not read since" : `resets ${whenWords(week.resetsAt, now)}`}
            </span>
          </>
        )}
      </Cell>
      <Cell label={NUMBER_LABELS.cost} part="cost">
        {plan === "shared" ? (
          <span className="caption">On the shared token</span>
        ) : kind === "api_key" ? (
          <>
            <span className="person-row__value">{claude ?? "Not said"}</span>
            {codex !== null && <span className="caption">Codex {codex}</span>}
          </>
        ) : plan === "none" ? (
          <>
            <span className="person-row__value">–</span>
            {codex !== null && <span className="caption">Codex {codex}</span>}
          </>
        ) : (
          <>
            <span className="person-row__value">Claude plan</span>
            <span className="caption">{codex !== null ? `Codex ${codex}` : "Not charged by the token"}</span>
          </>
        )}
      </Cell>
      <Cell label={NUMBER_LABELS.open} part="open">
        <span className="person-row__value">{numbers.openTickets === null ? "–" : numbers.openTickets}</span>
      </Cell>
      <Cell label={NUMBER_LABELS.runs} part="runs">
        <span className="person-row__value">{numbers.runsWeek}</span>
      </Cell>
    </>
  );
}

const NUMBER_LABELS = { plan: "Plan this week", cost: "Cost this month", open: "Open tickets", runs: "Runs this week" } as const;

/** One of a row's parts. On a narrow page the column's name shows over it. */
function Cell({ label, part, children }: { label: string; part: "role" | "linear" | "signed" | "plan" | "cost" | "open" | "runs"; children: ReactNode }) {
  return (
    <div className="person-row__cell" data-part={part}>
      <span className="person-row__label">{label}</span>
      {children}
    </div>
  );
}
