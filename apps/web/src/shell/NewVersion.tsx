import { useEffect, useRef, useState } from "react";
import { Button } from "../components/Button";
import { RefreshIcon } from "../components/icons";
import { BUILD, servedBuild } from "../lib/build";
import "./new-version.css";

/** How often a tab that is looked at asks which build is served. */
export const VERSION_EVERY_MS = 5 * 60_000;
/** And how soon after the last ask a change of page, or a tab looked at again, asks once more. */
export const VERSION_GAP_MS = 60_000;

/**
 * Says when a newer Autopilot is out than the one this tab runs, and offers to load it. A tab
 * left open across a deploy goes on running the old page against the new server, and what the
 * new page shows it never will. It is never loaded by itself: a person may be in the middle of
 * typing an answer, and a reload would lose it.
 *
 * It asks which build is served when the tab is looked at again, when the page changes, and
 * every five minutes while it is looked at; never more than once a minute. A build made by
 * hand names no commit and asks nothing.
 */
export function NewVersion({
  path,
  build = BUILD,
  read = servedBuild,
  reload = () => window.location.reload(),
}: {
  /** The page shown: a change of page is a moment to ask. */
  path: string;
  build?: string;
  read?: () => Promise<string | null>;
  reload?: () => void;
}) {
  const [newer, setNewer] = useState(false);
  const asked = useRef(Date.now());
  const look = useRef(() => {});
  useEffect(() => {
    let live = true;
    look.current = () => {
      if (build === "dev" || newer || document.visibilityState !== "visible") return;
      if (Date.now() - asked.current < VERSION_GAP_MS) return;
      asked.current = Date.now();
      void read().then((served) => {
        if (live && served !== null && served !== build) setNewer(true);
      });
    };
    return () => {
      live = false;
    };
  }, [build, newer, read]);

  useEffect(() => {
    const seen = () => look.current();
    document.addEventListener("visibilitychange", seen);
    const timer = window.setInterval(seen, VERSION_EVERY_MS);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => look.current(), [path]);

  if (!newer) return null;
  return (
    <div className="new-version" role="status">
      <RefreshIcon />
      <p className="new-version__text">
        A newer Autopilot is out. Reload to use it. Anything typed here and not sent is lost by a reload.
      </p>
      <Button variant="secondary" size="compact" onClick={reload}>
        Reload
      </Button>
    </div>
  );
}
