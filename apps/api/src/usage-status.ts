import {
  USAGE_STATUS_KEY,
  readUsageStatus,
  signInsOf,
  withSeen,
  type AgentSignIn,
  type SignInKind,
  type SignInSaved,
  type SignInSeen,
  type UsageStatusDoc,
  type ClaudePlan,
  type PlanId,
  planStatusKey,
} from "@autopilot/core";
import { safeReason } from "./errors";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import { triedAgain } from "./try-again";
import { readDoc } from "./web/settings/connector-config";
import { keepOwnSeen } from "./web/team/claude-token";
import { AGAIN, untilWritten } from "./web/tickets/record";

/**
 * How each agent signs in, as seen and as saved, and the read-the-plan task's state (core's
 * usage-status.ts). The seen kinds and the read live in one document (USAGE_STATUS_KEY),
 * changed by conditional writes over the version read; the saved kinds are the connectors'
 * record's: Claude's token's kind as its shape said at its save, and Codex's key, which is only
 * ever an API key, from when it was saved. No secret is read for either.
 */

const WHERE = "usage status";

/**
 * The document, or null when there is none, or no bucket. Throws when it cannot be read. A
 * person's own plan (Team, step 4) has its own, for its fresh read; how their token signs in is
 * kept with them (claude-token.ts).
 */
export async function readStatus(deps: Deps, plan: PlanId = "shared"): Promise<UsageStatusDoc | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  const there = await objects.getJsonTagged(planStatusKey(plan, USAGE_STATUS_KEY));
  return there === null ? null : readUsageStatus(there.value);
}

/**
 * Changes the document by a conditional write over the version read, tried again when another
 * copy wrote first. `change` says null for nothing to write. True when it wrote.
 */
export async function changeStatus(deps: Deps, change: (doc: UsageStatusDoc | null) => UsageStatusDoc | null, plan: PlanId = "shared"): Promise<boolean> {
  const objects = deps.ui.development.writes;
  if (!objects) return false;
  const key = planStatusKey(plan, USAGE_STATUS_KEY);
  return triedAgain(deps, () =>
    untilWritten(deps, async () => {
      const there = await objects.getJsonTagged(key);
      // A document that cannot be read is started again: what is seen next says the rest.
      const next = change(there === null ? null : readUsageStatus(there.value));
      if (next === null) return false;
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      return (await objects.putJsonIf(key, next, condition)) !== null ? true : AGAIN;
    }),
  );
}

/**
 * Keeps what a worker (or the fill) saw of each sign-in: the newer wins. Never throws. A run on a
 * person's own Claude token (`plan`, Team, step 3) says how that token signs in: kept with them,
 * never as the shared token's.
 */
export async function keepSeen(deps: Deps, given: SignInSeen, plan?: ClaudePlan | null): Promise<void> {
  const seen = { ...given };
  if (plan?.whose === "person" && seen.anthropic) {
    await keepOwnSeen(deps, plan.person, seen.anthropic);
    delete seen.anthropic;
  }
  if (Object.keys(seen).length === 0) return;
  try {
    if (await changeStatus(deps, (doc) => withSeen(doc, seen))) await moveStamp(deps).catch(() => undefined);
  } catch (error) {
    deps.recent.note(WHERE, `how the agents sign in was not kept: ${safeReason(error)}`);
  }
}

/** Each agent's saved kind, from the connectors' record. Empty when it cannot be read. Never throws. */
export async function savedSignIns(deps: Deps): Promise<SignInSaved> {
  const writes = deps.ui.connectors.writes;
  if (!writes) return {};
  try {
    const { doc } = await readDoc(writes);
    const saved: SignInSaved = {};
    const claude = doc.fields["claude-token"];
    if (claude?.set && claude.kind) saved.anthropic = { kind: claude.kind, at: Date.parse(claude.at) };
    // The Codex connector takes an API key and nothing else.
    const codex = doc.fields["codex-key"];
    if (codex?.set) saved.openai = { kind: "api_key", at: Date.parse(codex.at) };
    for (const company of ["anthropic", "openai"] as const) {
      const one = saved[company];
      if (one && !(Number.isFinite(one.at) && one.at > 0)) delete saved[company];
    }
    return saved;
  } catch (error) {
    deps.recent.note(WHERE, `the saved credentials' kinds could not be read: ${safeReason(error)}`);
    return {};
  }
}

/** Each agent's sign-in for the page, and the document read for it (null when none or unreadable). Never throws. */
export async function usageSignIns(deps: Deps): Promise<{ signIn: AgentSignIn[]; doc: UsageStatusDoc | null }> {
  let doc: UsageStatusDoc | null = null;
  try {
    doc = await readStatus(deps);
  } catch (error) {
    deps.recent.note(WHERE, `how the agents sign in could not be read: ${safeReason(error)}`);
  }
  return { signIn: signInsOf(doc?.seen ?? {}, await savedSignIns(deps)), doc };
}

/** Claude's sign-in kind as best known now: seen, else saved, else null. Never throws. */
export async function claudeKindNow(deps: Deps): Promise<SignInKind | null> {
  const { signIn } = await usageSignIns(deps);
  return signIn.find((one) => one.company === "anthropic")?.kind ?? null;
}
