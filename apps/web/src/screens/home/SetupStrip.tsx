import { SIGN_IN_PROVIDER } from "../../api/client";
import type { SetupItem, SetupKey } from "../../api/types";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import { setupStateLabel, setupStateTone } from "../../lib/labels";
import { Link } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

/** Each connection's name, and what it gives Autopilot. */
const SETUP: Record<SetupKey, { name: string; unlocks: string }> = {
  linear: { name: "Linear", unlocks: "Tickets, readiness and Send" },
  github: { name: SIGN_IN_PROVIDER, unlocks: "Pull requests, merges and repo checks" },
  claude: { name: "Claude", unlocks: "Plans each ticket and writes the change" },
  codex: { name: "Codex", unlocks: "Reviews each pull request Autopilot opens" },
  figma: { name: "Figma", unlocks: "Designs for UI tickets" },
  aws: { name: "AWS", unlocks: "Runs the worker for each ticket" },
};

/** A connection's name and what it unlocks. Null for one this app does not know yet. */
const setupOf = (key: SetupKey) =>
  (SETUP as Record<string, { name: string; unlocks: string } | undefined>)[key] ?? null;

/** Figma is connected in Settings, on Agent tools, where the page opens. */
const connectsInSettings = (item: SetupItem) =>
  item.key === "figma" && item.state === "missing" && isReady(PATHS.settings);

/**
 * What Autopilot is connected to, and what each connection unlocks. One line until it is
 * opened. It goes away once everything is connected.
 */
export function SetupStrip({ items, now }: { items: SetupItem[] | undefined; now: number }) {
  const known = (items ?? []).filter((item) => setupOf(item.key) !== null);
  const connected = known.filter((item) => item.state === "connected").length;
  if (known.length === 0 || connected === known.length) return null;
  return (
    <details className="setup">
      <summary className="setup__summary">
        <span className="section-title">Setup</span>
        <span>
          {connected} of {known.length} connected
        </span>
        <span className="caption setup__hint">What each one unlocks</span>
      </summary>
      <ul className="setup__list" role="list">
        {known.map((item) => {
          // An install's own name for it, when it has one: its runner without AWS, in AWS's place.
          const { name: usual, unlocks } = setupOf(item.key)!;
          const name = item.name ?? usual;
          const when = item.at ? formatAgo(item.at, now) : "";
          return (
            <li key={item.key} className="setup__item">
              <span className="setup__name">{name}</span>
              <StatusMark tone={setupStateTone(item.state)} label={setupStateLabel(item.state)} />
              <span className="caption setup__detail">
                {item.detail}
                {when !== "" && ` · ${when}`}
                {connectsInSettings(item) && (
                  <>
                    {" · "}
                    <Link className="text-link" href={PATHS.settings}>
                      Connect Figma
                    </Link>
                  </>
                )}
              </span>
              <span className="caption setup__unlocks">{unlocks}</span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
