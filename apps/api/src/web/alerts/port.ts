import { wholeBucket } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import type { TaggedObjects } from "../ops/port";
import { PUSH_TIMEOUT_MS, type PushRequest } from "./push";

/** What the alerts need from outside. */
export interface AlertsPort {
  /** The bucket's conditional reads and writes: Autopilot's push key and the browsers that take alerts. Null without a bucket. */
  objects: TaggedObjects | null;
  /** Sends one message to a push service, and gives its status. Throws when it cannot be reached in time. */
  send(request: PushRequest): Promise<number>;
}

export function alertsPort(base: PortBase): AlertsPort {
  return {
    objects: wholeBucket(base.objects),
    send: async (request) => {
      const response = await fetch(request.endpoint, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.status;
    },
  };
}
