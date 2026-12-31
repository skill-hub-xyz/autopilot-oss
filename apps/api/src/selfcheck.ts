import { repositories, assertRunTokenKey, redact } from "@autopilot/core";
import { UNREADABLE, type TaskSummary } from "@autopilot/connectors/aws";
import { WEB_SECRET_KEY } from "./config";
import { safeReason } from "./errors";
import { setupUnfinished } from "./first-run";
import type { Deps } from "./ports";
import type { Decision } from "./recent";
import { planAccess } from "./runs";
import { runLimit } from "./web/settings/runs-at-once";
import { keptMembers, teamOrg } from "./web/team/members";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SelfcheckResult {
  ok: boolean;
  build: string;
  checks: Check[];
  /** The worker tasks ECS still remembers, oldest first: running, or stopped in the last hour. */
  tasks: TaskSummary[];
  /** What this copy of the function decided lately, oldest first. May be empty. */
  recent: Decision[];
}

/**
 * Run by CI after each deploy, by invoking the function directly. There are no logs, so
 * this is how a broken setup is seen: each check says in words what works and what does
 * not. It reads and lists only. It starts no task and writes nothing to Linear or GitHub.
 * No secret value appears in the result.
 *
 * It also shows two things that can be seen nowhere else: the function's last few
 * decisions (a delivery that was turned away leaves no other trace), and the recent worker
 * tasks with the reason ECS gives for each one that stopped.
 */
export async function selfcheck(deps: Deps): Promise<SelfcheckResult> {
  const checks: Check[] = [];
  // A new install, before first-run setup has made its GitHub App and saved its values: what
  // waits on setup passes, with a note saying where to finish it, and the deploy goes through.
  const unfinished = await setupUnfinished(deps);
  const WAITS_ON_SETUP = new Set(["control secret", "Linear API key", "Linear ticket read", "GitHub App key", "GitHub App installation", "planning access", "web app sign-in"]);
  const check = async (name: string, run: () => Promise<string>) => {
    try {
      checks.push({ name, ok: true, detail: await run() });
    } catch (error) {
      if (unfinished !== null && WAITS_ON_SETUP.has(name)) checks.push({ name, ok: true, detail: `${unfinished} (${safeReason(error)})` });
      else checks.push({ name, ok: false, detail: safeReason(error) });
    }
  };

  await check("control secret", async () => {
    // Read now. A value that was corrected a moment ago has to show in this very check,
    // and the checks below then use what this one read.
    assertRunTokenKey((await deps.secrets({ fresh: true })).runTokenKey);
    return "readable, all keys present";
  });

  await check("Linear API key", async () => {
    await (await deps.linear()).viewer();
    return "accepted by Linear";
  });

  // The same two reads every run depends on, tried on a ticket that is already there.
  await check("Linear ticket read", async () => {
    if (!deps.env.teamKey) throw new Error("no Linear team is set: name it in Settings, Connectors, or in LINEAR_TEAM_KEY");
    const linear = await deps.linear();
    const ticket = await linear.sampleIssue(deps.env.teamKey);
    if (!ticket) throw new Error(`the key can read no ticket in team ${deps.env.teamKey}`);
    const comments = await linear.commentBodies(ticket.id);
    return `read ${ticket.identifier}: ${ticket.labels.length} label(s), ${comments.length} comment(s)`;
  });

  await check("GitHub App key", async () => {
    const app = await (await deps.githubApp()).describe();
    return `accepted by GitHub as ${app.slug}`;
  });

  // A new install has no repositories until its owner signs in and adds them, which needs this
  // deploy first: none yet is not a failure, and the check says where they are added.
  const NONE_YET = "no repositories yet: add them in Settings, Repositories";

  await check("GitHub App installation", async () => {
    if (repositories().length === 0) return NONE_YET;
    const app = await deps.githubApp();
    const on: string[] = [];
    const off: string[] = [];
    for (const target of repositories()) {
      const id = await app.repoInstallationId(target.owner, target.name);
      (id === null ? off : on).push(target.name);
    }
    if (on.length === 0) throw new Error(`installed on none of: ${off.join(", ")}`);
    return off.length > 0
      ? `installed on ${on.join(", ")}; not on ${off.join(", ")}`
      : `installed on ${on.join(", ")}`;
  });

  // A ticket whose title names no repository is planned from all of them, with one token.
  await check("planning access", async () => {
    if (repositories().length === 0) return NONE_YET;
    const access = await planAccess(deps);
    if (typeof access === "string") throw new Error(access);
    return `one read-only token reads ${access.repos.map((repo) => repo.name).join(", ")}`;
  });

  await check("ECS cluster", async () => {
    const running = await deps.launcher.countRunning();
    // Settings' runs at once. One that cannot be read limits nothing, and the decisions say why.
    const limit = await runLimit(deps, "selfcheck");
    return `reachable, ${running} worker task(s) running, ${limit === null ? "no limit" : `limit ${limit}`}`;
  });

  // The web app is optional. Once its address is set, its sign-in has to be complete.
  const web = deps.env.web;
  if (web.state !== "off") {
    await check("web app sign-in", async () => {
      if (web.state === "wrong") throw new Error(web.problem);
      if (!(await deps.secrets()).githubAppClientSecret) {
        throw new Error(`the control secret lacks ${WEB_SECRET_KEY}`);
      }
      const app = await (await deps.githubApp()).describe();
      if (!app.clientId) throw new Error("GitHub did not say what the App's client id is");
      const accounts = web.config.adminIds.length;
      return `for ${web.config.origin}, ${accounts} account(s) set at install; ${await membersSaid(deps)}`;
    });
  }

  let tasks: TaskSummary[] = [];
  await check("worker tasks", async () => {
    tasks = (await deps.launcher.recentTasks()).map(showable);
    if (tasks.length === 0) return "none running, none stopped in the last hour";
    const stopped = tasks.filter((task) => task.lastStatus === "STOPPED").length;
    const closed = tasks.filter((task) => task.lastStatus === UNREADABLE).length;
    const seen = `${tasks.length - stopped - closed} running or starting, ${stopped} stopped in the last hour`;
    // Not a failure of the setup. The function may describe only tasks that carry its tag,
    // so this is most likely a task that something other than Autopilot started.
    return closed === 0
      ? seen
      : `${seen}, ${closed} that could not be read (most likely started without the tag Project = autopilot)`;
  });

  return {
    ok: checks.every((c) => c.ok),
    build: deps.env.build,
    checks,
    tasks,
    recent: deps.recent.list(),
  };
}

/** ECS writes the reasons. They name resources, not values; still, nothing shaped like a credential is shown. */
function showable(task: TaskSummary): TaskSummary {
  const text = (value?: string) => (value ? redact(value).slice(0, 400) : undefined);
  return {
    ...task,
    stoppedReason: text(task.stoppedReason),
    containerReason: text(task.containerReason),
  };
}

/** What the self-check says of the organization's members: who else may sign in. Never fails. */
async function membersSaid(deps: Deps): Promise<string> {
  const org = await teamOrg(deps);
  if (!org) return "no organization's members: no repositories yet";
  if (!deps.ui.team.objects) return `${org}'s members are not kept: no bucket`;
  const kept = await keptMembers(deps);
  if (kept === null) return `${org}'s members not read yet`;
  if (kept.access.state !== "granted") return `${org}'s members cannot be read: the App's Members permission is ${kept.access.state === "not-asked" ? "not asked for" : "not approved"}`;
  const readAt = Date.parse(kept.readAt);
  const age = readAt > 0 ? `${Math.round((deps.now() - readAt) / 60_000)} min ago` : "not yet in full";
  return `${kept.members.length} member(s) of ${org}, read ${age}`;
}
