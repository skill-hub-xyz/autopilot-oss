import { sendTicket } from "../../send";
import type { WebRoute } from "../route";
import { showDraft, startDraft } from "./drafts";
import { createTickets, updateTicket } from "./save";
import { showSkills } from "./skills";
import { showTicket, showUsage } from "./ticket";

/** A draft as a person edited it: a description, a done-when list and the reasons, in any script. */
const DRAFT_BYTES = 24_000;

/** New task, the Send sheet and the Fix flow: the endpoints. */
export const TICKETS_ROUTES: readonly WebRoute[] = [
  {
    method: "POST",
    path: "/api/send",
    handle: ({ body, who, deps }) => sendTicket(body, who, deps),
  },
  { method: "POST", path: "/api/drafts", maxBytes: DRAFT_BYTES, handle: startDraft },
  { method: "GET", path: "/api/drafts/:id", handle: showDraft },
  { method: "POST", path: "/api/tickets", maxBytes: DRAFT_BYTES, handle: createTickets },
  { method: "GET", path: "/api/tickets/:key", ticket: "key", reviewers: true, handle: showTicket },
  { method: "POST", path: "/api/tickets/:key", ticket: "key", maxBytes: DRAFT_BYTES, handle: updateTicket },
  { method: "GET", path: "/api/linear/usage", handle: showUsage },
  { method: "GET", path: "/api/repos/:repo/skills", handle: showSkills },
];
