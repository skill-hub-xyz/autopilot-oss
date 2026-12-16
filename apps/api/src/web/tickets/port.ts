import {
  LinearWriter,
  type LinearTicket,
  type MadeTicket,
  type NewTicket,
  type TicketCount,
} from "@autopilot/connectors/linear-write";
import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";

/**
 * New task, the Send sheet and the Fix flow: what this area needs from outside that Deps does
 * not already give. Linear's ticket writes and the reads they need, and the bucket's
 * conditional reads and writes that drafts are kept with. Tests replace the
 * whole port.
 */
export interface TicketsPort {
  /** Linear, with the API key from the control secret. */
  linear(): Promise<LinearTickets>;
  /** Where drafts are kept: the bucket. Null until it exists. */
  drafts: DraftObjects | null;
}

/**
 * The bucket, as drafts are kept in it: each write names what it found, so that two requests
 * at the same moment cannot undo each other. ObjectStore in @autopilot/connectors has these.
 */
export interface DraftObjects {
  /** The JSON at a key, and its ETag. Null when there is nothing there. */
  getJsonTagged(key: string): Promise<{ value: unknown; etag: string } | null>;
  /**
   * Writes only when the condition holds: `ifNoneMatch: "*"`, nothing is at the key yet;
   * `ifMatch`, what is there is still the version with that ETag. Gives the new ETag. Null
   * when the condition does not hold, or nothing is at the key for `ifMatch`: nothing was
   * written.
   */
  putJsonIf(key: string, value: unknown, condition: { ifNoneMatch: "*" } | { ifMatch: string }): Promise<string | null>;
}

export interface LinearTickets {
  /** By its key or its id. Null when Linear has no such ticket. */
  ticket(keyOrId: string): Promise<LinearTicket | null>;
  teamId(teamKey: string): Promise<string | null>;
  /** The team's label of that name, or else the workspace's. */
  labelId(teamKey: string, name: string): Promise<string | null>;
  /** Refused when Linear has a ticket under the id given. */
  create(ticket: NewTicket): Promise<MadeTicket>;
  update(id: string, change: { title: string; description: string }): Promise<void>;
  addLabel(id: string, labelId: string): Promise<void>;
  ticketCount(): Promise<TicketCount>;
}

export function ticketsPort(base: PortBase): TicketsPort {
  return {
    linear: async () => new LinearWriter((await base.secrets()).linearApiKey),
    drafts: wholeBucket(base.objects),
  };
}
