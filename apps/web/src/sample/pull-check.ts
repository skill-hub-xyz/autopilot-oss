/**
 * Made-up data: Feature detail's Security check. Between them the samples show each state the
 * card draws: ENG-911's backend half brings in two findings (a vulnerable package and a leaked
 * secret), its web half nothing new; ENG-902's brings in nothing new; ENG-901's could not run,
 * and is from before the latest commit. Every other ticket has no check, and so no card.
 */
import type { FeatureExplanations, PullSecurityCheck } from "../api/types";

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const older = (sha: string) => [...sha].reverse().join("");

function checkFor(ticket: string, pull: { repo: string; number: number }, headSha: string, now: number): PullSecurityCheck | null {
  switch (`${ticket}|${pull.repo}#${pull.number}`) {
    case "ENG-911|example-org/backend#35":
      return {
        ran: true,
        commit: headSha,
        atHead: true,
        at: iso(now - 2 * HOUR),
        count: 2,
        findings: [
          { severity: "critical", title: "Prototype pollution in lodash", place: "pnpm-lock.yaml:812" },
          { severity: "high", title: "A leaked secret", place: "src/auth/limits/store.ts" },
        ],
        more: false,
        note: null,
      };
    case "ENG-901|example-org/web#12":
      return {
        ran: false,
        commit: older(headSha),
        atHead: false,
        at: iso(now - 26 * HOUR),
        count: 0,
        findings: [],
        more: false,
        note: "There was no time left in the run to check it.",
      };
    case "ENG-902|example-org/backend#31":
      return { ran: true, commit: headSha, atHead: true, at: iso(now - 30 * 60_000), count: 0, findings: [], more: false, note: null };
    default:
      return ticket === "ENG-911"
        ? { ran: true, commit: headSha, atHead: true, at: iso(now - 2 * HOUR), count: 0, findings: [], more: false, note: null }
        : null;
  }
}

/** The sample explanations, each with its pull request's check where it has one. */
export function withSampleChecks(explanations: FeatureExplanations, now: number): FeatureExplanations {
  return {
    ...explanations,
    pulls: explanations.pulls.map((entry) => {
      const security = checkFor(explanations.key, entry.pull, entry.headSha, now);
      return security ? { ...entry, security } : entry;
    }),
  };
}
