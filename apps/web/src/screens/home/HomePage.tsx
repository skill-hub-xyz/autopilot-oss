import { useState } from "react";
import { setPaused } from "../../api/client";
import { useSignedIn } from "../../api/signed-in";
import { failureWords, useResourceCache } from "../../api/resource";
import type { Params } from "../../lib/router";
import { useShell } from "../../shell/useShell";
import { useTicketsView } from "../mine";
import { Home, type PauseState } from "./Home";
import { useHome } from "./useHome";

/**
 * Home, as the router shows it. Whether Autopilot is paused is the frame's to read: Home reads
 * the same answer, after its own, and turns the switch.
 */
export function HomePage(_props: { params: Params }) {
  // Home first: the frame's data is no part of the page's, and must not hold it up.
  // Whose tickets: the person's own and the unassigned ones, or everyone's for an admin who asks.
  const view = useTicketsView();
  const home = useHome(view.shown);
  const shell = useShell();
  const cache = useResourceCache();
  const role = useSignedIn()?.role;
  const [turning, setTurning] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // What the switch was turned to here, until the frame's next answer says so too.
  const [turned, setTurned] = useState<{ paused: boolean; at: number } | null>(null);

  const paused =
    turned !== null && (shell.at === null || shell.at < turned.at) ? turned.paused : (shell.data?.paused ?? null);
  const pause: PauseState = {
    paused,
    turning,
    error: failed,
    // Pausing stops new work for everyone: an admin's switch.
    canTurn: role !== "member",
    turn() {
      if (paused === null || turning) return;
      setTurning(true);
      setFailed(null);
      setPaused(!paused).then(
        (now) => {
          const at = Date.now();
          if (shell.data) cache?.put("/api/shell", { ...shell.data, paused: now.paused }, at);
          setTurned({ paused: now.paused, at });
          setTurning(false);
        },
        (cause: unknown) => {
          setTurning(false);
          setFailed(failureWords(cause));
        },
      );
    },
  };
  return <Home home={home} pause={pause} view={view} />;
}
