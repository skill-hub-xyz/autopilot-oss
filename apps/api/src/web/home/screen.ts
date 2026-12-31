import type {
  CardFacts,
  CheckState,
  Gate,
  HomeScreen,
  InFlightRun,
  ReviewState,
  Reviewer,
  RunSummary,
} from "@autopilot/core";
import type { OpenPull } from "@autopilot/connectors/github-pulls";
import { loadHome } from "../../home";
import type { Deps } from "../../ports";
import { openPullsOf, pullsIn, reviewOf, targetOf } from "../development/facts";
import { ownOf } from "../development/own-pulls";
import { productionSummary } from "../ops/provide";
import { notBuilt } from "../route";
import { activeRuns } from "../runs/provide";
import { RUNS_ROUTES } from "../runs/routes";
import type { View } from "../team/mine";
import { homeFor } from "../team/shown";

/**
 * Home as its screen shows it: the board (home.ts, kept for a few seconds), and around it what
 * other areas tell: the live runs' steps, production, and each pull request's checks and
 * reviews on the cards. None of those fails Home: each is left out when it cannot be told.
 */

/** Whether a run can be stopped from Home yet: its endpoint is built. */
export const canStop = () =>
  RUNS_ROUTES.some((route) => route.method === "POST" && route.path === "/api/runs/:id/stop" && route.handle !== notBuilt);

/** What the live run says it is doing, on the run Home found in the notes. */
function withLive(run: InFlightRun, live: readonly RunSummary[]): InFlightRun {
  const found = live.find((each) => each.runId === run.runId);
  if (!found) return run;
  return {
    ...run,
    repo: run.repo ?? found.repo,
    phase: found.phase,
    doing: found.doing || null,
    command: found.command,
    filesChanged: found.filesChanged,
  };
}

interface PullWord {
  checks: CheckState;
  review: ReviewState;
  by: Reviewer | null;
}

/** "Checks passed · Codex approved both": a card's line, for the pull requests it waits on. */
export function lineOf(words: readonly PullWord[]): string {
  const checks = words.some((word) => word.checks === "failed")
    ? "Checks failed"
    : words.some((word) => word.checks === "running")
      ? "Checks running"
      : words.some((word) => word.checks === "passed")
        ? "Checks passed"
        : "No checks";
  const all = words.length;
  const review = words.some((word) => word.review === "changes")
    ? words.some((word) => word.review === "changes" && word.by === "codex")
      ? "Codex asked for changes"
      : "Changes asked"
    : words.every((word) => word.review === "approved")
      ? words.every((word) => word.by === "codex")
        ? `Codex approved${all === 2 ? " both" : all > 2 ? ` all ${all}` : ""}`
        : "Approved"
      : words.some((word) => word.review === "waiting")
        ? "Review asked for"
        : "Not reviewed yet";
  return `${checks} · ${review}`;
}

/**
 * The card's line from what GitHub says of each pull request it waits on. When one of them is
 * missing from GitHub's answer, or GitHub did not answer just now for its repository or its
 * checks, the line says the state is not fully known: one pull request's state never stands for
 * the feature's, and checks from before do not stand for now.
 */
async function lineFor(deps: Deps, gate: Gate): Promise<string | null> {
  const open = (gate.parts ?? []).flatMap((part) => (part.pull?.state === "open" ? [part.pull] : []));
  if (open.length === 0) return null;
  const found = await Promise.all(
    open.map(async (ref): Promise<OpenPull | null> => {
      const target = targetOf(ref.repo);
      if (!target) return null;
      const list = await openPullsOf(deps, target).catch(() => null);
      if (!list) return null;
      const pull = pullsIn(list).find((each) => each.number === ref.number);
      return pull && !pull.checksStale ? pull : null;
    }),
  );
  const pulls = found.filter((pull): pull is OpenPull => pull !== null);
  if (pulls.length < open.length) {
    return open.length === 1
      ? "Checks and review not known just now"
      : `Not fully known: GitHub gave ${pulls.length} of ${open.length} pull requests just now`;
  }
  // Codex's word is read from a pull request's text only where it is Autopilot's own (own-pulls.ts).
  const own = await ownOf(deps, pulls);
  return lineOf(pulls.map((pull) => ({ checks: pull.checks, ...reviewOf(pull, own) })));
}

/** Each card's facts, with the line for the cards that wait on a merge. */
async function cardsOf(deps: Deps, home: HomeScreen): Promise<Record<string, CardFacts>> {
  const cards: Record<string, CardFacts> = { ...home.cards };
  const merges = home.gates.filter((gate) => gate.kind === "ready_to_merge");
  if (merges.length === 0) return cards;
  await Promise.all(
    merges.map(async (gate) => {
      const line = await lineFor(deps, gate).catch(() => null);
      cards[gate.id] = { line, questions: cards[gate.id]?.questions ?? [] };
    }),
  );
  return cards;
}

/** GET /api/home, cut to whose tickets the call asks for (web/team/shown.ts). */
export async function homeScreen(deps: Deps, view: View): Promise<HomeScreen> {
  const home = await homeFor(deps, await loadHome(deps), view);
  const [production, live, cards] = await Promise.all([
    Promise.resolve()
      .then(() => productionSummary(deps))
      .catch(() => null),
    Promise.resolve()
      .then(() => activeRuns(deps))
      .catch((): RunSummary[] => []),
    cardsOf(deps, home).catch(() => home.cards ?? {}),
  ]);
  return {
    ...home,
    inFlight: (home.inFlight ?? []).map((run) => withLive(run, live)),
    production,
    cards,
    canStop: canStop(),
  };
}
