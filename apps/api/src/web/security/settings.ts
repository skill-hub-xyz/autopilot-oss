import { checkSecuritySettings } from "@autopilot/core";
import { SECURITY_KEYS, readKeptSettings, savedSettings, toSettingsData, type KeptSettings, type SeenRepository, type SummaryDoc } from "@autopilot/core/security";
import { json } from "../../http";
import type { Deps } from "../../ports";
import type { WebRoute } from "../route";
import { repositoriesSeen } from "./registry";
import { keepBaseUrl } from "./schedule";
import { answering, bucketOf, changeDoc, readSettings, readSummary, refuse } from "./store";

/**
 * Security's settings.
 *
 * GET /api/security/settings  SecuritySettingsData
 * PUT /api/security/settings  SaveSecuritySettingsRequest, answers SecuritySettingsData
 *
 * A save is checked by the contract's own check (checkSecuritySettings), turned into what is
 * kept by savedSettings, which answers SECURITY_SAID.noRepo for a repository the GitHub App
 * cannot see, and kept with changeDoc: only on the version that was read, made again on a
 * newer one, so two saves at once both land whole and the last is what holds. A source a save
 * leaves out stays as it is. toSettingsData makes the answer.
 *
 * The schedule reads the settings afresh on each tick, so a save holds from the next scan, and
 * a scan going now carries on as it was started. Each call also keeps the function's own
 * address for the tick (keepBaseUrl), which has no request to take it from.
 *
 * Beside a source, Settings says what stands in its way though it is on: each repository's
 * summary may say so in `sourceNotes`, a sentence by the source's key. Each note names its
 * repository, by its name alone while one owner has them all and in full otherwise.
 */

/**
 * What stands in each source's way, by the source's key, from the summary: one repository's
 * note, and how many more have one. Only repositories the App sees are named. The notes were
 * checked when the summary was read (readSummaryDoc).
 */
export function sourceNotes(summary: SummaryDoc, repositories: readonly SeenRepository[]): Record<string, string> {
  const oneOwner = new Set(repositories.map((repository) => repository.owner.toLowerCase())).size <= 1;
  const byKey = new Map<string, string[]>();
  for (const repository of repositories) {
    const notes = summary.repositories[String(repository.id)]?.sourceNotes ?? {};
    const name = oneOwner ? repository.name : repository.fullName;
    for (const [key, sentence] of Object.entries(notes)) {
      const named = sentence.toLowerCase().includes(name.toLowerCase()) ? sentence : `${name}: ${sentence}`;
      byKey.set(key, [...(byKey.get(key) ?? []), named]);
    }
  }
  const said: Record<string, string> = {};
  for (const [key, notes] of byKey) {
    const more = notes.length - 1;
    said[key] = more === 0 ? notes[0]! : `${notes[0]} Something stands in its way in ${more} more ${more === 1 ? "repository" : "repositories"} too.`;
  }
  return said;
}

async function answer(deps: Deps, settings: KeptSettings, repositories: readonly SeenRepository[]) {
  let notes: Record<string, string> = {};
  try {
    notes = sourceNotes(await readSummary(deps), repositories);
  } catch {
    // The notes only help: the settings are shown without them.
  }
  return json(200, toSettingsData(settings, repositories, { now: deps.now(), canSave: true, whyNot: null, notes }));
}

export const showSettings: WebRoute["handle"] = ({ deps }) =>
  answering(async () => {
    bucketOf(deps);
    const [settings, seen] = await Promise.all([readSettings(deps), repositoriesSeen(deps)]);
    await keepBaseUrl(deps);
    return answer(deps, settings, seen.repositories);
  });

export const saveSettings: WebRoute["handle"] = ({ deps, body, who }) =>
  answering(async () => {
    const checked = checkSecuritySettings(body);
    if (!checked.ok) return refuse(checked.why);
    bucketOf(deps);
    const seen = await repositoriesSeen(deps);
    const at = new Date(deps.now()).toISOString();
    let wrong: string | null = null;
    const { doc } = await changeDoc(deps, SECURITY_KEYS.settings, readKeptSettings, (kept) => {
      const next = savedSettings(kept, checked.value, seen.repositories, who.login, at);
      if (typeof next === "string") {
        wrong = next;
        return null;
      }
      wrong = null;
      return next;
    });
    if (wrong !== null) return refuse(wrong);
    deps.recent.note("PUT /api/security/settings", `${who.login} saved Security's settings`);
    await keepBaseUrl(deps);
    return answer(deps, doc, seen.repositories);
  });
