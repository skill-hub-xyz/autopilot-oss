import { GitHubApp, type OrgAccess, type OrgMember } from "@autopilot/connectors/github";
import { LinearClient, type LinearTeamPerson } from "@autopilot/connectors/linear";
import { PersonSecrets, type SecretDates } from "@autopilot/connectors/aws-sm";
import { wholeBucket } from "@autopilot/connectors/file-store";
import { peopleSecretPrefix } from "../../config";
import type { PortBase } from "../../ports";
import type { TaggedObjects } from "../ops/port";

/** What Settings, Team and the sign-in's check of who may come in need from outside. */
export interface TeamPort {
  /** The bucket's conditional reads and writes: who is in the organization, and each person's links. Null without a bucket. */
  objects: TaggedObjects | null;
  /** What the App may see of the organization. Null when it is not installed there. */
  orgAccess(org: string): Promise<OrgAccess | null>;
  /** Everyone in the organization, owners marked. Needs the Members permission. */
  orgMembers(installationId: number, org: string): Promise<OrgMember[]>;
  /** One account's membership now. Null: not an active member. */
  membership(installationId: number, org: string, login: string): Promise<{ id: number; owner: boolean } | null>;
  /** The Linear team's active people, with their emails (the key is an admin's). */
  linearPeople(teamKey: string): Promise<LinearTeamPerson[]>;
  /** Each person's own Claude token secret (Team, step 3). Null when the install names no place for them. */
  claudeTokens: OwnTokenSecrets | null;
}

/**
 * Each person's own Claude token, one secret each under `prefix` (see PersonSecrets in
 * @autopilot/connectors). Made, changed, dated and deleted here; never read back.
 */
export interface OwnTokenSecrets {
  /** Ends with "/": a person's secret is this and their GitHub id. */
  prefix: string;
  describe(name: string): Promise<SecretDates | null>;
  put(name: string, text: string, description: string): Promise<void>;
  remove(name: string): Promise<boolean>;
  /** The secret's text, for a run of its person only (claude-token.ts). Null: there is none. */
  read(name: string, signal?: AbortSignal): Promise<string | null>;
}

export function teamPort(base: PortBase): TeamPort {
  const app = async () => {
    const secrets = await base.secrets();
    return new GitHubApp(secrets.githubAppId, secrets.githubAppPrivateKey);
  };
  return {
    objects: wholeBucket(base.objects),
    orgAccess: async (org) => (await app()).orgAccess(org),
    orgMembers: async (installationId, org) => (await app()).orgMembers(installationId, org),
    membership: async (installationId, org, login) => (await app()).membership(installationId, org, login),
    linearPeople: async (teamKey) => new LinearClient((await base.secrets()).linearApiKey).teamPeople(teamKey),
    claudeTokens: ownTokenSecrets(base),
  };
}

function ownTokenSecrets(base: PortBase): OwnTokenSecrets | null {
  const prefix = peopleSecretPrefix(base.env.ui);
  if (prefix === null) return null;
  const secrets = new PersonSecrets(base.runtime?.secrets);
  return {
    prefix,
    describe: (name) => secrets.describe(name),
    put: (name, text, description) => secrets.put(name, text, description),
    remove: (name) => secrets.remove(name),
    read: (name, signal) => secrets.read(name, signal),
  };
}
