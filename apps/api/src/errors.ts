import { redact } from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";

/**
 * A short description of a failure that is safe to show on a ticket or in a CI log:
 * which service, which status, the start of its answer. Never what we sent.
 */
export function safeReason(error: unknown): string {
  if (error instanceof HttpError) {
    return redact(`${error.service} answered ${error.status}: ${error.bodySnippet}`).slice(0, 300);
  }
  if (error instanceof Error) {
    return redact(`${error.name}: ${error.message}`).replace(/\s+/g, " ").slice(0, 300);
  }
  return "unknown error";
}
