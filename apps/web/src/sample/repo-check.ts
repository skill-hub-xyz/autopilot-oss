import { REPO_QUESTION, type PendingAsk } from "@autopilot/core/screens";
import { ago } from "./home";

/**
 * The repository check in the samples: two tickets whose titles name no repository. For one, the
 * check could not tell the repository and asks which, with the repositories as choices; for the
 * other, it is looking over the repositories now.
 */
export const REPO_CHECK_ASKS = { key: "ENG-915", title: "Show the account owner on the settings page", runId: "c4ec4c4ec915" } as const;
export const REPO_CHECKING = { key: "ENG-916", title: "Let people sign in with a link sent by email", runId: "c4ec4c4ec916" } as const;

const MINUTE = 60_000;

/** The check's question, as the server keeps it: a question left for later, its options the repositories it may be. */
export function sampleRepoAsk(): PendingAsk {
  return {
    v: 1,
    askId: "a4ec4c4ec9150",
    kind: "questions",
    questions: [
      {
        question: REPO_QUESTION,
        header: "Repository",
        multiSelect: true,
        options: [
          { label: "example-org/web", description: "The web app has a settings page with the account's details." },
          { label: "example-org/mobile", description: "The mobile app has a settings screen of its own." },
        ],
      },
    ],
    runId: REPO_CHECK_ASKS.runId,
    askedAt: ago(8 * MINUTE),
    waitUntil: ago(8 * MINUTE),
    parkedAt: ago(8 * MINUTE),
    ticket: REPO_CHECK_ASKS.key,
  };
}
