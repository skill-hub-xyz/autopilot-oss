import type { RepoKey, SourceState } from "../../api/types";

/**
 * What Runners, Releases and Environments share: how old a region's data is when it comes
 * from several sources, and a few ways of saying numbers.
 */

/**
 * A region's age: that of its oldest source that has answered, or of the answer itself.
 * It failed when the last call failed, or when the server could not read one of its sources
 * and shows that source's last answer.
 */
export function regionAge(
  sources: readonly SourceState[],
  fetched: { at: number | null; error: string | null },
): { at: string | number | null; failed: boolean } {
  const read = sources
    .filter((source) => !source.off && source.at !== null)
    .map((source) => source.at as string)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    at: read[0] ?? fetched.at,
    failed: fetched.error !== null || sources.some((source) => source.failed),
  };
}

/** "45 s", "4 min 05 s", "12 min", "1 h 20 min". */
export function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole} s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 10) {
    const rest = whole % 60;
    return rest === 0 ? `${minutes} min` : `${minutes} min ${String(rest).padStart(2, "0")} s`;
  }
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "a", "a and b", "a, b and c". */
export function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** A repository's own name, or its key when the server did not say. */
export const nameOf = (names: Partial<Record<RepoKey, string>>, repo: RepoKey) => names[repo] ?? repo;
