import { useEffect, useState } from "react";
import { useSignedIn } from "../../api/signed-in";
import { PageHeader } from "../../components/PageHeader";
import { Tabs, tabPanelId } from "../../components/Tabs";
import type { Params } from "../../lib/router";
import { Account } from "./Account";
import { AgentTools } from "./AgentTools";
import { Connectors } from "./Connectors";
import { Models } from "./Models";
import { SecuritySettings } from "../security/SecuritySettings";
import { Repositories } from "./Repositories";
import { RunAuto } from "./RunAuto";
import { RunsAtOnce } from "./RunsAtOnce";
import { Skills } from "./Skills";
import { Team } from "./Team";
import "./settings.css";

type TabKey = "connectors" | "repositories" | "tools" | "skills" | "models" | "runs" | "security" | "team" | "account";

const TABS = [
  { key: "connectors", label: "Connectors" },
  { key: "repositories", label: "Repositories" },
  { key: "tools", label: "Agent tools" },
  { key: "skills", label: "Skills" },
  { key: "models", label: "Models" },
  { key: "runs", label: "Runs" },
  { key: "security", label: "Security" },
  { key: "team", label: "Team" },
  { key: "account", label: "Your account" },
] as const;

const ID_BASE = "settings";

/** A member's tabs (Team, step 4): their own account, and the skills to read. */
const MEMBER_TABS = [
  { key: "account", label: "Your account" },
  { key: "skills", label: "Skills" },
] as const;

/** The tab the address names (?tab=connectors), or Agent tools, where the design opens. */
function tabInAddress(): TabKey {
  const named = new URLSearchParams(window.location.search).get("tab");
  return named === "connectors" ||
    named === "repositories" ||
    named === "skills" ||
    named === "models" ||
    named === "runs" ||
    named === "security" ||
    named === "team" ||
    named === "account"
    ? named
    : "tools";
}

/** Keeps the tab in the address, so a reload or a shared link opens it. The rest stays. */
function putInAddress(tab: TabKey): void {
  const params = new URLSearchParams(window.location.search);
  params.set("tab", tab);
  const { pathname, hash } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}?${params.toString()}${hash}`);
}

/**
 * Settings. An admin has the organization's: Connectors, Repositories (the repositories
 * Autopilot works on), Agent tools, Skills (the library, roles and reviews per repository), Models
 * (the Claude models a ticket can be sent with), Runs (how many may go at once), Security (when scans run) and Team (who may sign in, their roles
 * and Linear accounts), and their own account last. A member has their own account, and the
 * skills to read: only an admin changes them.
 */
export function SettingsPage(props: { params: Params }) {
  const role = useSignedIn()?.role ?? "admin";
  if (role === "member") return <MemberSettings />;
  return <OrganizationSettings {...props} />;
}

function MemberSettings() {
  const [tab, setTab] = useState<"account" | "skills">(() => (tabInAddress() === "skills" ? "skills" : "account"));
  const select = (next: "account" | "skills") => {
    setTab(next);
    putInAddress(next);
  };
  return (
    <>
      <PageHeader title="Settings" />
      <div className="settings">
        <Tabs label="Settings sections" idBase={ID_BASE} tabs={MEMBER_TABS} selected={tab} onSelect={select} />
        <div role="tabpanel" id={tabPanelId(ID_BASE, tab)} aria-labelledby={`${ID_BASE}-tab-${tab}`} className="settings__panel">
          {tab === "skills" ? <Skills member /> : <Account />}
        </div>
      </div>
    </>
  );
}

function OrganizationSettings(_props: { params: Params }) {
  const [tab, setTab] = useState<TabKey>(tabInAddress);
  // A narrow window cannot show every tab at once: the chosen one is brought into view.
  useEffect(() => {
    document.getElementById(`${ID_BASE}-tab-${tab}`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab]);
  const select = (next: TabKey) => {
    setTab(next);
    putInAddress(next);
  };
  return (
    <>
      <PageHeader title="Settings" />
      <div className="settings">
        <Tabs label="Settings sections" idBase={ID_BASE} tabs={TABS} selected={tab} onSelect={select} />
        <div
          role="tabpanel"
          id={tabPanelId(ID_BASE, tab)}
          aria-labelledby={`${ID_BASE}-tab-${tab}`}
          className="settings__panel"
        >
          {tab === "connectors" ? (
            <Connectors />
          ) : tab === "repositories" ? (
            <Repositories />
          ) : tab === "skills" ? (
            <Skills />
          ) : tab === "models" ? (
            <Models />
          ) : tab === "runs" ? (
            <div className="settings__section">
              <RunsAtOnce />
              <RunAuto />
            </div>
          ) : tab === "security" ? (
            <SecuritySettings />
          ) : tab === "team" ? (
            <Team />
          ) : tab === "account" ? (
            <Account admin />
          ) : (
            <AgentTools />
          )}
        </div>
      </div>
    </>
  );
}
