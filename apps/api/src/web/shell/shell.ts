import { isRecord, keptModelsFrame, needsYouCount, repoFullName, repositories, type HomeScreen, type Role, type ShellAsk, type ShellData } from "@autopilot/core";
import { safeReason } from "../../errors";
import { loadHome } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { readPause, writePause } from "../../store";
import { developmentCount } from "../development/provide";
import { securityCount } from "../security/count";
import { settingsNeedAttention } from "../settings/provide";
import { runAutoKeptNow } from "../settings/run-auto";
import { runLimit } from "../settings/runs-at-once";
import { ownView } from "../team/mine";
import { homeFor } from "../team/shown";
import { withReviewAsks } from "../reviews/lists";

/**
 * What the sidebar shows on every screen. Each part is read on its own and a part that fails
 * is left out, so the frame always draws: a missing count is no badge, not an error page.
 */
export async function loadShell(deps: Deps, who: { id: number; role: Role; login?: string }): Promise<HttpResponse> {
  const { role } = who;
  // What waits on this person: their own tickets and the unassigned ones, whatever the page shows (web/team/mine.ts).
  const view = await ownView(deps, who);
  const [pause, home, slots, development, settings, security, runAuto] = await Promise.all([
    readPause(deps.ui.store).catch(() => null),
    // Home's own answer, which is kept for a minute: the frame asks Linear nothing of its own.
    // With the reviews asked of them, which count too (reviews/lists.ts).
    loadHome(deps)
      .then((read) => homeFor(deps, read, view))
      .then((read) => (who.login === undefined ? read : withReviewAsks(deps, read, { id: who.id, login: who.login })))
      .catch(() => null),
    // How many may run at once is Settings' word, and never fails: no limit when it cannot be read.
    Promise.all([deps.launcher.countRunning(), runLimit(deps, "GET /api/shell")])
      .then(([used, total]) => ({ used, total }))
      .catch(() => null),
    developmentCount(deps, view).catch(() => null),
    settingsNeedAttention(deps).catch(() => false),
    // The critical and high findings that wait on a person. None, or a count that cannot be read: no badge.
    securityCount(deps).catch(() => null),
    // Settings, Runs' switches, for what the Send sheet and the run page say happens next. Never fails: off when unread.
    runAutoKeptNow(deps, "GET /api/shell").then((kept) => ({
      approvePlans: kept.approvePlans.on,
      takeRecommended: kept.takeRecommended.on,
      autoMerge: kept.autoMerge.on,
    })),
  ]);
  const data: ShellData = {
    generatedAt: new Date(deps.now()).toISOString(),
    paused: pause === null ? null : pause.paused,
    needsYou: home === null ? null : needsYouCount(home),
    slots,
    counts: { ...(development === null ? {} : { development }), ...(security === null ? {} : { security }) },
    // Only an admin can see to what Settings needs.
    attention: settings && role === "admin" ? ["settings"] : [],
    asks: home === null ? null : asksOf(home),
    role,
    // As Settings, Repositories has them: how every page names a repository, and what New task offers.
    repos: repositories().map((target) => ({
      key: target.key,
      repo: repoFullName(target),
      name: target.name,
      kind: target.kind,
      prefix: target.prefix,
    })),
    // The Claude models a person may pick, members too: Settings, Models' list in force (models.ts).
    models: keptModelsFrame(),
    runAuto,
  };
  return json(200, data);
}

/**
 * What Claude asks that waits for a person, from Home's gates: each live run's question or plan,
 * and each ticket whose run stopped to ask. Every one is answered on the ticket's page.
 */
export function asksOf(home: HomeScreen): ShellAsk[] {
  const asks: ShellAsk[] = [];
  for (const gate of home.gates) {
    const about = { id: gate.id, ticketKey: gate.ticketKey, ticketTitle: gate.ticketTitle };
    if (gate.kind === "session" && gate.ask) {
      const line = gate.ask.kind === "plan" ? gate.ask.plan.summary : (gate.ask.questions[0]?.question ?? null);
      asks.push({ ...about, kind: gate.ask.kind, line: line || null, page: "feature" });
    } else if (gate.kind === "questions") {
      asks.push({ ...about, kind: "questions", line: home.cards?.[gate.id]?.questions[0] ?? null, page: "feature" });
    }
  }
  return asks;
}

/** POST /api/pause: `{ "paused": true }` stops new runs from starting; false lets them start again. */
export async function setPause(body: unknown, login: string, deps: Deps): Promise<HttpResponse> {
  if (!isRecord(body) || typeof body.paused !== "boolean") {
    return json(400, { error: "say paused: true or false" });
  }
  const store = deps.ui.store;
  // Kept in one copy's memory, a pause would hold for some requests and not for others.
  if (!store) return json(409, { error: "Autopilot has no bucket to keep the setting in yet" });
  try {
    const state = await writePause(store, body.paused, login, deps.now());
    deps.recent.note("POST /api/pause", `${login} ${state.paused ? "paused" : "resumed"} Autopilot`);
    return json(200, { paused: state.paused });
  } catch (error) {
    deps.recent.note("POST /api/pause", `the setting could not be saved: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
}
