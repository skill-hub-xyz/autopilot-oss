/**
 * How each area's made-up answers plug into the stand-in server (server.ts). Each area keeps
 * its answers in `sample/<area>.ts`, so adding an area edits no other area's file.
 */
import type { Params } from "../lib/router";

export interface SampleCall {
  /** The address's named parts, such as `id` in /api/runs/:id/events. */
  params: Params;
  query: URLSearchParams;
  /** What a POST or a PUT sent, as JSON. */
  body: unknown;
  /** `?sample=` in the page's address: a case such as `empty`, `error`, `slow` or `paused`. */
  scenario: string | null;
}

export interface SampleAnswer {
  status: number;
  body: unknown;
}

export interface SampleRoute {
  method: "GET" | "POST" | "PUT";
  /** The same pattern as the server's route, such as /api/features/:key. */
  path: string;
  answer(call: SampleCall): SampleAnswer | Promise<SampleAnswer>;
}
