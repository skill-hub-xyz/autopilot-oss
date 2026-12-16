import { sayCarryingOn, sayWaiting, type ClaudeOutcome } from "../claude";
import { CARRY_ON, CARRY_ON_AFRESH, carryOnAt } from "../limits";
import type { UsageStep } from "@autopilot/core";
import type { StepKit } from "./kit";

/**
 * The Claude plan's usage limit in a step of a run after the session: fixing the tests or the
 * checks, answering the code review, resolving a merge, looking at the change again, explaining
 * it (docs/sessions.md, "The plan's usage limit"). The plan is the only limit a run has, and a
 * run waits for it to reset, as the session does.
 *
 * Here and not in runClaude: a session's Claude Code stays there while it waits, and is told to
 * carry on in its open input. A step's Claude Code has ended at the limit, so carrying on means
 * starting it again, and what decides whether to is the run's: the person's Stop, the run's
 * clock and the step's own deadline, which the kit has and runClaude does not.
 */
export interface LimitedAsk {
  /** What Claude Code is asked first. */
  prompt: string;
  /**
   * The step runs in the run's own conversation (`--resume`): after the reset it carries on there,
   * told only CARRY_ON. Otherwise it is asked again afresh, with CARRY_ON_AFRESH below its prompt.
   */
  resumed: boolean;
  /** When the step must have ended (epoch ms, on the run's clock): a wait that would pass it is not made. */
  until: number;
  /** The now bar's words as it carries on. */
  doing: string;
  /**
   * What Claude Code asked again afresh is told below its prompt. Default CARRY_ON_AFRESH, which
   * speaks of what it changed in its copy: a run that changes no files says something else.
   */
  afresh?: string;
  /**
   * Another Claude Code of the run is alive as the agent beside this one: the session, waiting on
   * the person or on the limit, while this one resolves a merge of the newest code. The wait then
   * ends none of the agent's programs, as the step itself does not.
   */
  besideSession?: boolean;
  /** The step of the run that asks, for its waits in the run's record. Left out: a wait is not recorded. */
  step?: UsageStep;
}

/**
 * Asks Claude Code through `ask`, and, each time it ends at the plan's usage limit, waits for the
 * limit to reset and asks again, until it ends some other way. A wait ends at once on Stop, and
 * the limit's outcome is handed back as it came: the caller ends as it does for any stop. Where
 * the wait would reach the step's deadline, it is not made, and the outcome is handed back too;
 * so too where the wait ended at or past the deadline.
 * The wait is no call's time: each call records its own (usage.ts).
 */
export async function throughLimit<T>(
  kit: StepKit,
  given: LimitedAsk,
  ask: (prompt: string) => Promise<ClaudeOutcome<T>>,
): Promise<ClaudeOutcome<T>> {
  const { ctx } = kit;
  const told = { log: ctx.log, events: kit.events, doing: given.doing };
  let prompt = given.prompt;
  for (let hits = 1; ; hits++) {
    const outcome = await ask(prompt);
    if (outcome.ok || outcome.limit === undefined || ctx.stopRequested?.() === true) return outcome;
    // The reset is the plan's clock, the deadline the run's.
    const wall = Date.now();
    const waitMs = Math.max(0, carryOnAt(outcome.limit, hits, wall, ctx.limitMarginMs) - wall);
    if (ctx.now() + waitMs >= given.until) {
      ctx.log.step("Claude Code reached the Claude plan's usage limit, and the run's time is up before it resets");
      return outcome;
    }
    // Nothing of what it started goes on while it waits, unless that would end the session too.
    if (given.besideSession !== true) await kit.stopUser(ctx.agent);
    sayWaiting(told, outcome.limit, wall + waitMs, wall, "the step");
    // Kept as a step of the run's own, with the window that refused it (usage.ts).
    const waitEnds = given.step !== undefined ? ctx.usage?.waitBegins(given.step, outcome.limit.type) : undefined;
    await kit.sleep(waitMs);
    waitEnds?.();
    if (ctx.stopRequested?.() === true) return outcome;
    // A sleep can end late: the deadline still bounds the step.
    if (ctx.now() >= given.until) {
      ctx.log.step("The wait for the Claude plan's usage limit ended after the run's time was up");
      return outcome;
    }
    sayCarryingOn(told);
    prompt = given.resumed ? CARRY_ON : `${given.prompt}\n\n${given.afresh ?? CARRY_ON_AFRESH}`;
  }
}
