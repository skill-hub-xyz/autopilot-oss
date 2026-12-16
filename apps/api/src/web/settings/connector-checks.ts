import { randomBytes } from "node:crypto";
import { redact, repositories } from "@autopilot/core";
import { GitHubApp } from "@autopilot/connectors/github";
import { HttpError, requestJson, type FetchLike } from "@autopilot/connectors/http";
import { OpenAIAdmin, OpenAIAdminError } from "@autopilot/connectors/openai-admin";
import { safeReason } from "../../errors";

/**
 * A value is checked with its own provider before it is saved, so that a wrong one never
 * replaces a working one. Each goes only to its provider's fixed address, never to one a
 * person typed, in a header or a body and never in an address. What a provider answered is
 * kept for the function's own notes, cleaned of the value first: never shown on the page.
 */

export type CheckOutcome = "ok" | "refused" | "unreachable";

export interface Checked<T extends string = CheckOutcome> {
  outcome: T;
  /** For the function's notes: what went wrong, without the value. */
  reason?: string;
}

export interface CredentialChecks {
  /** Linear: who the key is, and that the team is in its workspace. */
  linear(apiKey: string, teamKey: string): Promise<Checked<CheckOutcome | "no-team">>;
  /** GitHub: the App, signed as with this key, and that it is installed on every repository Autopilot works on. */
  githubApp(appId: string, privateKey: string): Promise<Checked<CheckOutcome | "not-installed">>;
  /** GitHub: whether the token exchange takes the App's client id with this secret. */
  githubClientSecret(clientId: string, clientSecret: string): Promise<Checked<"ok" | "refused" | "unconfirmed">>;
  /** OpenAI: whether the key is taken, by listing the models, which costs nothing. */
  openai(apiKey: string): Promise<Checked>;
  /**
   * OpenAI: whether an admin key may read the organization's costs: one small read, of one day
   * (the key's check before a save, and its Test). Costs nothing.
   */
  openaiAdmin(adminKey: string, nowMs: number): Promise<Checked>;
}

const LINEAR = "https://api.linear.app/graphql";
const GITHUB_TOKEN_EXCHANGE = "https://github.com/login/oauth/access_token";
const OPENAI_MODELS = "https://api.openai.com/v1/models";
const TIMEOUT_MS = 8_000;
const USER_AGENT = "autopilot";

/** What went wrong, never with the value in it, whatever the provider echoed. */
export const reasonWithout = (error: unknown, value: string): string => redact(safeReason(error), [value]);

const refusedStatus = (status: number) => status === 401 || status === 403;

const KEY_CHECK = `query AutopilotKeyCheck($team: String!) {
  viewer { id }
  teams(filter: { key: { eq: $team } }) { nodes { key } }
}`;

export function credentialChecks(fetchImpl?: FetchLike): CredentialChecks {
  return {
    async linear(apiKey, teamKey) {
      let answer: {
        data?: { viewer?: { id?: unknown } | null; teams?: { nodes?: { key?: unknown }[] | null } | null } | null;
        errors?: { message?: string }[];
      };
      try {
        answer = await requestJson(
          "Linear",
          LINEAR,
          {
            method: "POST",
            headers: { "content-type": "application/json", authorization: apiKey },
            body: JSON.stringify({ query: KEY_CHECK, variables: { team: teamKey } }),
          },
          { fetchImpl, timeoutMs: TIMEOUT_MS },
        );
      } catch (error) {
        const reason = reasonWithout(error, apiKey);
        // Linear answers a key it does not know with 400 and an authentication error.
        if (error instanceof HttpError && (refusedStatus(error.status) || (error.status === 400 && /authenticat/i.test(error.bodySnippet)))) {
          return { outcome: "refused", reason };
        }
        return { outcome: "unreachable", reason };
      }
      const said = (answer?.errors ?? []).map((one) => one.message ?? "").join("; ");
      if (said !== "") {
        const reason = redact(`Linear: ${said}`, [apiKey]).slice(0, 300);
        return { outcome: /authenticat|forbidden|unauthori/i.test(said) ? "refused" : "unreachable", reason };
      }
      if (typeof answer?.data?.viewer?.id !== "string") return { outcome: "refused", reason: "Linear named nobody for the key" };
      // No team is set yet on a new install: the key is checked alone, and the team after it.
      if (teamKey === "") return { outcome: "ok" };
      const teams = answer.data.teams?.nodes ?? [];
      return teams.some((one) => one.key === teamKey) ? { outcome: "ok" } : { outcome: "no-team" };
    },

    async githubApp(appId, privateKey) {
      const app = new GitHubApp(appId, privateKey, fetchImpl);
      try {
        const described = await app.describe();
        if (String(described.id) !== appId) return { outcome: "refused", reason: "GitHub named another App" };
        const installed = await Promise.all(
          repositories().map(async (target) => (await app.repoInstallationId(target.owner, target.name)) !== null),
        );
        const missing = repositories().filter((_, i) => !installed[i]).map((target) => target.name);
        return missing.length === 0 ? { outcome: "ok" } : { outcome: "not-installed", reason: `not installed on ${missing.join(", ")}` };
      } catch (error) {
        const reason = reasonWithout(error, privateKey);
        return error instanceof HttpError && refusedStatus(error.status)
          ? { outcome: "refused", reason }
          : { outcome: "unreachable", reason };
      }
    },

    /**
     * GitHub's token exchange is asked to trade a code that was never given out, with the App's
     * client id and this secret. GitHub's documentation on the exchange's errors
     * (docs.github.com, "Generating a user access token for a GitHub App", Troubleshooting) says
     * it answers `incorrect_client_credentials` when the client id or secret is wrong, and
     * `bad_verification_code` when the code is wrong. So `bad_verification_code` confirms the
     * secret, `incorrect_client_credentials` refuses it, and any other answer confirms nothing.
     */
    async githubClientSecret(clientId, clientSecret) {
      let answer: { access_token?: unknown; error?: unknown };
      try {
        answer = await requestJson(
          "GitHub",
          GITHUB_TOKEN_EXCHANGE,
          {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/x-www-form-urlencoded",
              "user-agent": USER_AGENT,
            },
            body: new URLSearchParams({
              client_id: clientId,
              client_secret: clientSecret,
              code: randomBytes(10).toString("hex"),
            }).toString(),
          },
          { fetchImpl, timeoutMs: TIMEOUT_MS },
        );
      } catch (error) {
        return { outcome: "unconfirmed", reason: reasonWithout(error, clientSecret) };
      }
      const word = typeof answer?.error === "string" ? answer.error.replace(/[^a-z_]/g, "").slice(0, 60) : "";
      if (word === "bad_verification_code") return { outcome: "ok" };
      if (word === "incorrect_client_credentials") return { outcome: "refused", reason: word };
      return { outcome: "unconfirmed", reason: word === "" ? "GitHub gave no error to go by" : `GitHub answered ${word}` };
    },

    async openaiAdmin(adminKey, nowMs) {
      const yesterday = Math.floor(nowMs / 86_400_000) * 86_400 - 86_400;
      try {
        await new OpenAIAdmin(adminKey, { fetchImpl }).costs(yesterday, { small: true });
        return { outcome: "ok" };
      } catch (error) {
        // The error says OpenAI's status alone: never what it answered.
        const reason = error instanceof OpenAIAdminError ? error.message : "the costs could not be read";
        return error instanceof OpenAIAdminError && error.refused ? { outcome: "refused", reason } : { outcome: "unreachable", reason };
      }
    },

    async openai(apiKey) {
      try {
        await requestJson(
          "OpenAI",
          OPENAI_MODELS,
          { method: "GET", headers: { authorization: `Bearer ${apiKey}`, "user-agent": USER_AGENT } },
          { fetchImpl, timeoutMs: TIMEOUT_MS },
        );
        return { outcome: "ok" };
      } catch (error) {
        const reason = reasonWithout(error, apiKey);
        return error instanceof HttpError && refusedStatus(error.status)
          ? { outcome: "refused", reason }
          : { outcome: "unreachable", reason };
      }
    },
  };
}
