import { useEffect, type ReactNode } from "react";
import { useResource } from "../../api/resource";
import { useSignedIn } from "../../api/signed-in";
import type { AccountData } from "../../api/types";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, PersonIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { roleLabel } from "../../lib/labels";
import { GitHubActsAs } from "./GitHubActsAs";
import { LinearAccount } from "./LinearAccount";
import { OwnToken } from "./OwnToken";
import { PersonCell } from "./Team";
import { ACCOUNT_KEY, getAccount, isNotThere } from "./team-api";
import "./team.css";

/** "sample-approver", "sample-approver or sample-lead", "a, b or c". */
function either(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "an admin";
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/**
 * Settings for a member: their own account (who they are, their role from GitHub, and the Linear
 * account Autopilot matched to them, which only an admin changes), and who to ask about everything else. A member sees none of the
 * organization's settings: connectors, agent tools, skills, models, runs and security are an admin's.
 */
export function Account({ admin = false }: { admin?: boolean }) {
  const { data, at, loading, error, reload } = useResource(ACCOUNT_KEY, getAccount);
  const me = useSignedIn()?.login ?? "";
  const meta = (
    <div className="settings__meta">
      <DataAge at={data !== null && !isNotThere(data) ? data.generatedAt : at} failed={error !== null} />
      <Button variant="tertiary" size="compact" icon={<RefreshIcon />} disabled={loading} onClick={reload}>
        {loading ? "Refreshing" : "Refresh"}
      </Button>
    </div>
  );
  if (data === null) {
    return (
      <div className="settings__section">
        <div className="settings__intro">
          <p className="settings__lead">Your account in Autopilot.</p>
          {meta}
        </div>
        {error === null ? (
          <div className="team" aria-busy="true" aria-label="Reading your account">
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
                detail={`Your account could not be read. ${error}`}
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
      <div className="card">
        <div className="card__body">
          <EmptyState
            role="status"
            icon={<PersonIcon />}
            line="Your account is not there yet"
            detail="This Autopilot's server is older than this page. It comes with the server's next deploy; nothing else is affected."
          />
        </div>
      </div>
    );
  }
  return <Own account={data} me={me} meta={meta} error={error} reload={reload} admin={admin} />;
}

function Own({
  account,
  me,
  meta,
  error,
  reload,
  admin,
}: {
  account: AccountData;
  me: string;
  meta: ReactNode;
  error: string | null;
  reload: () => void;
  admin: boolean;
}) {
  const admins = account.admins.map((one) => one.login);
  // Sent here for the token (a ticket that waits for it, Home's quiet line): its line in view.
  useEffect(() => {
    if (window.location.hash === "#claude-token") document.getElementById("claude-token")?.scrollIntoView?.({ block: "start" });
  }, []);
  return (
    <div className="settings__section">
      <div className="settings__intro">
        <p className="settings__lead">
          {admin ? (
            <>Your own account in Autopilot: your Linear account, the Claude token your runs use, and Autopilot acting as you on GitHub.</>
          ) : (
            <>
              Your account in Autopilot. Connectors, agent tools, skills, models, runs and security are set for all of {account.org} by an
              admin: ask {either(admins)}.
            </>
          )}
        </p>
        {meta}
      </div>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing your account as it was read.
        </Notice>
      )}
      <section className="account" aria-labelledby="account-title">
        <h2 className="team__title" id="account-title">
          Your account
        </h2>
        <PersonCell person={account.me} you={false} />
        <dl className="account__lines">
          <div className="account__line">
            <dt>Role</dt>
            <dd>
              <span className="person-row__value">{roleLabel(account.me.role)}</span>
              <span className="caption">
                Roles come from GitHub: the owners of {account.org} are admins, everyone else is a member.
              </span>
            </dd>
          </div>
          <div className="account__line">
            <dt>Linear account</dt>
            <dd>
              <LinearAccount person={account.me} choices={null} me={me} own canChange={false} taken={new Map()} />
              <span className="caption">
                {account.me.linear === null
                  ? admin
                    ? "Autopilot uses it to tell your tickets from everyone else's. Link it on the Team tab."
                    : "Autopilot uses it to tell your tickets from everyone else's. An admin can link it in Settings, Team."
                  : admin
                    ? "Autopilot uses it to tell your tickets from everyone else's. Change it on the Team tab."
                    : "Autopilot uses it to tell your tickets from everyone else's. Only an admin can change it."}
              </span>
            </dd>
          </div>
          {account.claude !== undefined && (
            <div className="account__line" id="claude-token">
              <dt>Claude token</dt>
              <dd>
                <OwnToken token={account.claude} />
                <span className="caption">A Claude plan is one person's, so your runs count against your own plan.</span>
              </dd>
            </div>
          )}
        </dl>
      </section>
      {account.github !== undefined && <GitHubActsAs github={account.github} />}
    </div>
  );
}
