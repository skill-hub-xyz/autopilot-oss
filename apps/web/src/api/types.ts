/**
 * The contract with the API. It is written once, in `packages/core/src/web.ts`, and the
 * server answers in the same types, so the two cannot drift apart. Types are all the app
 * takes from there: none of the server's code is in it.
 */
export type {
  ActivityEvent,
  BacklogRow,
  ConflictWord,
  Gate,
  HeldBlocker,
  HeldWord,
  SessionGate,
  TicketGate,
  HomeData,
  NoAccessAnswer,
  NoAccessWhy,
  AdminsOnlyAnswer,
  PullRef,
  Readiness,
  RepoCheck,
  RepoKey,
  RepoReadiness,
  ReviewAsk,
  Role,
  SetAsideWait,
  Session,
  SetupItem,
  SetupKey,
  Status,
  Summary,
  TicketPart,
  TicketRow,
  WaitFrom,
} from "@autopilot/core/web";

/** The screens' contracts, one file per area in `packages/core/src/screens/`. */
export type * from "@autopilot/core/screens";
