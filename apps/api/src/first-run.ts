import { randomBytes, randomInt } from "node:crypto";
import {
  MAX_REPOSITORIES,
  REPO_KEY,
  SETUP_CODE_LENGTH,
  SETUP_CODE_LETTERS,
  checkRepositories,
  hmacSha256,
  isRecord,
  safeEqual,
  setRepositories,
  setupAddressOf,
  setupCodeOf,
  setupCodeShown,
  verifySession,
  type RepoTarget,
  type SetupAppForm,
  type SetupOpen,
  type SetupProgress,
} from "@autopilot/core";
import { convertAppManifest } from "@autopilot/connectors/github";
import type { WebSetting } from "./config";
import { safeReason } from "./errors";
import { bearerToken, json, type HttpRequest, type HttpResponse } from "./http";
import type { Deps, WebMemory } from "./ports";
import { moveStamp, sinceChange } from "./stamp";
import { saveSetupApp } from "./web/settings/connector-actions";
import { readDoc, teamOf, withinWait } from "./web/settings/connector-config";
import { SEEDED_BY } from "./web/settings/install-seed";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * First-run setup: a new install is set up from its own web page, with nothing prepared outside
 * Autopilot. Until a GitHub App is saved nobody can sign in, so the page at /setup is the only way
 * in, and it is guarded by a one-time code:
 *
 * 1. While the install has no GitHub App, the function makes a setup code once, keeps it in the
 *    bucket (config/setup.json), and prints it in its log at each start: "Open <address>/setup and
 *    enter <code>". Whoever can read the log owns the server; nobody else can type the code.
 * 2. The page asks for the code before anything else. Then the address people open (what GitHub
 *    sends them back to), and one button that has GitHub make the App from a manifest
 *    (appManifest): the permissions docs/connectors.md lists, and its addresses from the address.
 *    GitHub sends the browser back with a code, traded here for the App's id, key and secrets,
 *    saved in the control secret as Settings saves them (saveSetupApp). Never noted or answered.
 * 3. The person signs in with the new App, sending the setup code with the hand-off: they become
 *    the first admin (claimFirstAdmin), an account set at install from then on. Everyone else
 *    comes in by the team's own rules (web/team/members.ts).
 * 4. Linear, Claude and Codex are Settings' own forms, as that admin.
 * 5. Finish spends the code. The repositories the App was installed on become Settings,
 *    Repositories when none are set, as the install seed's would have (install-seed.ts).
 *
 * An install that has its GitHub App before anyone opens the page (one set up by hand, as
 * production is) never has a setup: GET /api/setup says closed, and /setup sends the browser home.
 */

export const SETUP_KEY = "config/setup.json";
/** How long a copy goes by the setup it read before reading it again, unless something changed meanwhile. */
const SETUP_TTL_MS = 15_000;
/** GitHub's code for a new App lasts an hour; so does setup's state for it. */
const CREATING_MS = 60 * 60_000;
/** The most a setup call's body may be. */
const MAX_SETUP_BYTES = 8_000;
/** Who Settings says saved what setup saved. */
export const SETUP_BY = "setup";

const NOTE = "setup";

/** What is kept of a setup, in config/setup.json. */
export interface SetupDoc {
  v: 1;
  /** The one-time code, as compared: SETUP_CODE_LENGTH of SETUP_CODE_LETTERS. */
  code: string;
  madeAt: string;
  /** When setup finished: the code is spent, and setup is closed for good. */
  spentAt?: string;
  /** Where people open Autopilot, as the browser writes it: what GitHub sends them back to. */
  address?: string;
  /**
   * The API's own address, where the web app reaches it on another one (the AWS install): where
   * GitHub sends a sign-in back to, and its webhook. Left out: the API is at `address`.
   */
  api?: string;
  /** The App GitHub is making: the state sent with the manifest, and since when. */
  creating?: { state: string; at: string };
  /** The App GitHub made. */
  app?: { id: number; slug: string; name: string; owner: string; organization?: boolean; at: string };
  /** The first admin: who signed in with the code. */
  admin?: { id: number; login: string; at: string };
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The kept setup, checked. Null when it is not one: it is then not used. */
export function setupDocOf(value: unknown): SetupDoc | null {
  if (!isRecord(value) || value.v !== 1) return null;
  const code = text(value.code);
  const madeAt = text(value.madeAt);
  if (code === null || setupCodeOf(code) !== code || madeAt === null) return null;
  const doc: SetupDoc = { v: 1, code, madeAt };
  if (text(value.spentAt)) doc.spentAt = value.spentAt as string;
  if (text(value.address) && addressOf(value.address as string) === value.address) doc.address = value.address as string;
  if (text(value.api) && addressOf(value.api as string) === value.api) doc.api = value.api as string;
  const creating = value.creating;
  if (isRecord(creating) && text(creating.state) && text(creating.at)) doc.creating = { state: creating.state as string, at: creating.at as string };
  const app = value.app;
  if (isRecord(app) && typeof app.id === "number" && text(app.slug) && text(app.name) && text(app.owner) && text(app.at)) {
    doc.app = { id: app.id, slug: app.slug as string, name: app.name as string, owner: app.owner as string, at: app.at as string };
    if (typeof app.organization === "boolean") doc.app.organization = app.organization;
  }
  const admin = value.admin;
  if (isRecord(admin) && typeof admin.id === "number" && text(admin.login) && text(admin.at)) {
    doc.admin = { id: admin.id, login: admin.login as string, at: admin.at as string };
  }
  return doc;
}

/** A new setup code: SETUP_CODE_LENGTH letters, each of 32, so 60 bits. */
export function newSetupCode(): string {
  let code = "";
  for (let i = 0; i < SETUP_CODE_LENGTH; i++) code += SETUP_CODE_LETTERS[randomInt(SETUP_CODE_LETTERS.length)];
  return code;
}

/** Whether what was typed is the code, compared in constant time. */
export function isTheCode(doc: SetupDoc, typed: unknown): boolean {
  const code = typeof typed === "string" && typed.length <= 64 ? setupCodeOf(typed) : null;
  return code !== null && safeEqual(Buffer.from(code), Buffer.from(doc.code));
}

/** An address as a browser writes it (@autopilot/core, setup.ts). */
export const addressOf = setupAddressOf;

/**
 * Whether GitHub can reach the address: https, and a name that is not this machine's or a private
 * network's. Only then is the App's webhook on.
 */
export function isPublicHttps(address: string): boolean {
  const url = new URL(address);
  if (url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(".") && !host.includes(":")) return false;
  if (host === "localhost" || /\.(localhost|local|internal|lan|home|test|example|invalid)$/.test(host)) return false;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  // An IPv6 literal: only a global one, not loopback, link-local or unique local.
  if (host.includes(":")) return !(host === "::1" || host.startsWith("fe80") || host.startsWith("fc") || host.startsWith("fd"));
  return true;
}

/**
 * What the App may do, exactly as docs/connectors.md lists it (a test reads that table): what runs
 * need on the repositories, the organization's members for who may sign in, and each person's
 * emails to match them to Linear. Dependabot's alerts feed Security. Workflows stay out on purpose.
 */
export const APP_PERMISSIONS = {
  actions: "write",
  checks: "read",
  statuses: "read",
  contents: "write",
  metadata: "read",
  pull_requests: "write",
  vulnerability_alerts: "read",
  members: "read",
  email_addresses: "read",
} as const;

/**
 * The manifest GitHub makes the App from. Every address in it comes from the address given, and
 * the API's own, where the web app reaches the API on another one: GitHub's sign-in and its
 * webhook go to the API, the rest to the page.
 */
/**
 * Account permissions (a person's own, such as their email addresses) are not taken in a manifest:
 * GitHub refuses the whole manifest ("Default permission records resource is not included in the
 * list"). They are added by hand on the App's permissions page, which setup links to.
 */
export const ACCOUNT_PERMISSIONS = ["email_addresses"] as const;

/** What the manifest asks for: every permission the docs list, but the account ones. */
export const MANIFEST_PERMISSIONS: Record<string, string> = Object.fromEntries(
  Object.entries(APP_PERMISSIONS).filter(([name]) => !(ACCOUNT_PERMISSIONS as readonly string[]).includes(name)),
);

/** The App's own permissions page on GitHub, where an account permission is added by hand. */
export const appPermissionsUrl = (slug: string, owner: string, organization: boolean): string =>
  organization
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/${encodeURIComponent(slug)}/permissions`
    : `https://github.com/settings/apps/${encodeURIComponent(slug)}/permissions`;

export function appManifest(address: string, suffix: string, api: string = address): Record<string, unknown> {
  return {
    name: `Autopilot ${suffix}`,
    url: address,
    description: "Takes labelled Linear tickets to reviewed pull requests.",
    // Autopilot takes no event from GitHub. GitHub refuses a webhook address it cannot reach
    // (localhost, a private network), so the webhook is in the manifest only where it can.
    ...(isPublicHttps(api) ? { hook_attributes: { url: `${api}/webhooks/github`, active: true } } : {}),
    redirect_url: `${address}/setup/github`,
    callback_urls: [`${api}/auth/callback`],
    // After the App is installed, GitHub sends the person back to the page they came from.
    setup_url: `${address}/setup`,
    setup_on_update: false,
    request_oauth_on_install: false,
    public: false,
    default_permissions: { ...MANIFEST_PERMISSIONS },
    default_events: [],
  };
}

/** Where GitHub takes the manifest: the person's own account, or an organization's. */
export const manifestAction = (org: string | null, state: string): string =>
  `${org === null ? "https://github.com/settings/apps/new" : `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new`}?state=${encodeURIComponent(state)}`;

/** GitHub's own rule for an account's name. */
const ACCOUNT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const SUFFIX = "abcdefghijkmnpqrstuvwxyz23456789";

const newSuffix = () => Array.from({ length: 6 }, () => SUFFIX[randomInt(SUFFIX.length)]).join("");

// ---------------------------------------------------------------------------------------------
// What each copy knows of the setup.

interface SetupMemory {
  /** When it was read, by this copy's clock. */
  at: number;
  state: SetupOpen;
  doc: SetupDoc | null;
  /** The code was printed by this copy. */
  announced?: boolean;
}

const memories = new WeakMap<WebMemory, SetupMemory>();
/** The web app's setting as the environment gave it, before setup's address and first admin. */
const envWeb = new WeakMap<object, WebSetting>();

/**
 * Whether the control secret holds a GitHub App, asked of the secret itself: what is kept of it may
 * be from before setup saved one. Throws when that cannot be known.
 */
async function appSaved(deps: Deps): Promise<boolean> {
  const control = deps.ui.connectors.control;
  if (!control) return (await deps.secrets()).githubAppId !== "";
  const now = await control.current(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]);
  return Boolean(now?.values.GITHUB_APP_ID && now.values.GITHUB_APP_PRIVATE_KEY);
}

interface Read {
  state: SetupOpen;
  doc: SetupDoc | null;
  etag: string | null;
}

/**
 * How setup stands now, read afresh. Closed: spent, or the install had its App without a setup.
 * Open: begun and not spent, or not begun and there is no App yet. Throws when it cannot be read.
 */
async function readSetup(deps: Deps): Promise<Read> {
  const writes = deps.ui.connectors.writes;
  if (!writes) return { state: (await appSaved(deps)) ? "closed" : "unknown", doc: null, etag: null };
  const kept = await writes.getJsonTagged(SETUP_KEY);
  const doc = kept ? setupDocOf(kept.value) : null;
  if (kept && !doc) deps.recent.note(NOTE, `${SETUP_KEY} could not be read: setup goes by the GitHub App alone`);
  if (doc?.spentAt) return { state: "closed", doc, etag: kept!.etag };
  if (doc) return { state: "open", doc, etag: kept!.etag };
  return { state: (await appSaved(deps)) ? "closed" : "open", doc: null, etag: kept?.etag ?? null };
}

/** A setup with its code, made once: of two copies that make one at once, the first stands. */
async function begun(deps: Deps, read: Read): Promise<Read> {
  if (read.state !== "open" || read.doc) return read;
  const writes = deps.ui.connectors.writes!;
  const doc: SetupDoc = { v: 1, code: newSetupCode(), madeAt: new Date(deps.now()).toISOString() };
  const etag = await writes.putJsonIf(SETUP_KEY, doc, read.etag === null ? { ifNoneMatch: "*" } : { ifMatch: read.etag });
  if (etag === null) return await readSetup(deps);
  deps.recent.note(NOTE, "made the setup code");
  return { state: "open", doc, etag };
}

/**
 * Changes the kept setup, over the version read, trying again when another writer came between.
 * `change` says null when there is nothing to write, or a refusal. Answers the setup as kept.
 */
async function changeSetup(
  deps: Deps,
  change: (doc: SetupDoc) => SetupDoc | null,
): Promise<SetupDoc | null> {
  const writes: ConditionalObjects = deps.ui.connectors.writes!;
  for (let attempt = 0; attempt < 4; attempt++) {
    const read = await readSetup(deps);
    if (!read.doc || read.state !== "open") return null;
    const next = change(read.doc);
    if (next === null) return read.doc;
    if ((await writes.putJsonIf(SETUP_KEY, next, { ifMatch: read.etag! })) !== null) {
      remember(deps, { state: next.spentAt ? "closed" : "open", doc: next });
      return next;
    }
  }
  throw new Error(`${SETUP_KEY} was busy`);
}

function remember(deps: Deps, read: { state: SetupOpen; doc: SetupDoc | null }): void {
  const before = memories.get(deps.webMemory);
  memories.set(deps.webMemory, { at: deps.now(), state: read.state, doc: read.doc, ...(before?.announced ? { announced: true } : {}) });
  applyWeb(deps, read.doc);
}

/**
 * The web app's setting with what setup kept: the first admin is an account set at install, and
 * where the environment names no address of the web app, the address setup saved is it. Without a
 * kept setup the setting is left exactly as it is.
 */
function applyWeb(deps: Deps, doc: SetupDoc | null): void {
  if (!envWeb.has(deps.env)) envWeb.set(deps.env, deps.env.web);
  if (!doc) return;
  const original = envWeb.get(deps.env)!;
  const admin = doc.admin?.id;
  if (original.state === "on") {
    const ids = original.config.adminIds;
    deps.env.web = admin === undefined || ids.includes(admin) ? original : { state: "on", config: { origin: original.config.origin, adminIds: [...ids, admin] } };
  } else if (doc.address) {
    deps.env.web = { state: "on", config: { origin: doc.address, adminIds: admin === undefined ? [] : [admin] } };
  }
}

const defaultLog = (line: string) => console.log(line);

/** Setup's page, as the log and the self-check name it. */
function setupPage(deps: Deps, doc: SetupDoc | null): string {
  const original = envWeb.get(deps.env) ?? deps.env.web;
  const where = original.state === "on" ? original.config.origin : (doc?.address ?? deps.publicBaseUrl ?? null);
  return where === null ? "Autopilot's address followed by /setup" : `${where.replace(/\/+$/, "")}/setup`;
}

/** Prints the code once per copy while setup is open: whoever reads the log may set it up. */
function announce(deps: Deps, memory: SetupMemory, log: (line: string) => void): void {
  if (memory.state !== "open" || !memory.doc || memory.announced) return;
  memory.announced = true;
  log(`Autopilot is not set up yet. Open ${setupPage(deps, memory.doc)} and enter ${setupCodeShown(memory.doc.code)}`);
}

/**
 * While setup is open, what the self-check says of a check that waits on it (the GitHub App, the
 * values setup saves): a pass, with this note, not a failed deploy. Null once setup is finished,
 * for an install set up without it, and when setup cannot be read: the checks then say what fails.
 */
export async function setupUnfinished(deps: Deps): Promise<string | null> {
  let memory = memories.get(deps.webMemory);
  if (!memory) {
    try {
      remember(deps, await readSetup(deps));
    } catch {
      return null;
    }
    memory = memories.get(deps.webMemory)!;
  }
  return memory.state === "open" ? `setup not finished: open ${setupPage(deps, memory.doc)}` : null;
}

/**
 * Puts setup's address and first admin in force for this call, as applyTeamKey does the team, and
 * prints the setup code the first time this copy finds setup open. Read again after a few seconds,
 * and at once when the change stamp moved; never again once setup is closed for good. It never
 * throws, and never holds a call up long: a slow bucket is tried again on the next call.
 */
export async function applySetup(deps: Deps, log: (line: string) => void = defaultLog): Promise<void> {
  if (!envWeb.has(deps.env)) envWeb.set(deps.env, deps.env.web);
  const memory = memories.get(deps.webMemory);
  if (memory) {
    // Production: set up without a setup. Nothing about it can change.
    const settled = memory.state === "closed" && (memory.doc === null || memory.doc.spentAt !== undefined);
    if (settled || (deps.now() - memory.at < SETUP_TTL_MS && sinceChange(deps, memory.at))) {
      applyWeb(deps, memory.doc);
      return;
    }
  }
  try {
    const read = await withinWait(readSetup(deps).then((one) => begun(deps, one)), memory ? 400 : 3_000);
    if (read === "late") return;
    remember(deps, read);
    announce(deps, memories.get(deps.webMemory)!, log);
  } catch {
    // Not known now: asked again in a few seconds. What was known stays in force meanwhile; the
    // page says it cannot read the setup, and the setup's own routes note why.
    memories.set(deps.webMemory, { at: deps.now(), state: memory?.state === "closed" ? "closed" : "unknown", doc: memory?.doc ?? null, ...(memory?.announced ? { announced: true } : {}) });
    if (memory?.doc) applyWeb(deps, memory.doc);
  }
}

/** The same, for a server to call as it starts: the code is in its log before anyone asks. */
export const announceSetup = (deps: Deps, log: (line: string) => void = defaultLog): Promise<void> => applySetup(deps, log);

/**
 * The GitHub App setup made, as this copy last read the setup: its id and the account it belongs
 * to. Null for an install set up without setup (production), and before this copy has read it.
 */
export function setupApp(deps: Deps): { id: number; owner: string } | null {
  const app = memories.get(deps.webMemory)?.doc?.app;
  return app ? { id: app.id, owner: app.owner } : null;
}

/** The API's address setup saved, once it has one: GitHub's App calls back to it. Null: none, or no setup. */
export function setupAddress(deps: Deps): string | null {
  const doc = memories.get(deps.webMemory)?.doc;
  return doc?.api ?? doc?.address ?? null;
}

/** Where a sign-in ends: the setup page while setup is open, else Home. */
export function afterSignIn(deps: Deps): string {
  return memories.get(deps.webMemory)?.state === "open" ? "/setup" : "/";
}

// ---------------------------------------------------------------------------------------------
// The first admin.

/**
 * Whoever signs in with the setup code while setup is open, once the App is made, becomes the
 * first admin, unless someone else already is. True: this person is it. Never throws: a sign-in
 * goes on by the team's rules when this cannot be decided.
 */
export async function claimFirstAdmin(deps: Deps, typed: unknown, who: { id: number; login: string }): Promise<boolean> {
  try {
    const read = await readSetup(deps);
    if (read.state !== "open" || !read.doc?.app || !isTheCode(read.doc, typed)) return false;
    if (read.doc.admin) return read.doc.admin.id === who.id;
    const kept = await changeSetup(deps, (doc) =>
      doc.admin || !doc.app ? null : { ...doc, admin: { id: who.id, login: who.login, at: new Date(deps.now()).toISOString() } },
    );
    const mine = kept?.admin?.id === who.id;
    if (mine) deps.recent.note(NOTE, `${who.login} signed in with the setup code: the first admin`);
    return mine;
  } catch (error) {
    deps.recent.note(NOTE, `could not make ${who.login} the first admin: ${safeReason(error)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The routes.

export const isSetupRoute = (path: string): boolean => path === "/api/setup" || path.startsWith("/api/setup/");

const refuse = (status: number, error: string) => json(status, { error });

/** The kept setup for a call that sent its code: or why the call is refused. */
async function withCode(deps: Deps, body: unknown): Promise<{ doc: SetupDoc } | HttpResponse> {
  if (!isRecord(body) || typeof body.code !== "string") return refuse(400, "bad request");
  if (!deps.ui.connectors.writes) return refuse(409, "nowhere to keep it");
  let read: Read;
  try {
    read = await readSetup(deps);
  } catch (error) {
    deps.recent.note(NOTE, `could not be read: ${safeReason(error)}`);
    return refuse(503, "setup cannot be read");
  }
  if (read.state === "closed") return refuse(409, "setup is done");
  if (!read.doc) return refuse(503, "setup cannot be read");
  if (!isTheCode(read.doc, body.code)) {
    deps.recent.note(NOTE, "turned away a wrong setup code");
    return refuse(403, "wrong code");
  }
  return { doc: read.doc };
}

/** How far setup has come, for the page. */
async function progressOf(deps: Deps, doc: SetupDoc): Promise<SetupProgress> {
  const writes = deps.ui.connectors.writes!;
  const connectors = (await readDoc(writes)).doc;
  const set = (key: keyof typeof connectors.fields) => connectors.fields[key]?.set === true;
  const secrets = await deps.secrets().catch(() => null);
  const team = teamOf(connectors) ?? (deps.env.teamKey || null);
  let repositories: number | null = null;
  if (doc.app) {
    try {
      repositories = (await deps.ui.security.repositories()).repositories.length;
    } catch (error) {
      deps.recent.note(NOTE, `where the App is installed could not be read: ${safeReason(error)}`);
    }
  }
  // A value put in the worker's secret outside Settings (the AWS install's first values) counts too.
  const worker = set("claude-token") && set("codex-key") ? null : await deps.ui.connectors.worker?.current(["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"]).catch(() => null);
  return {
    address: doc.address ?? null,
    github: doc.app
      ? {
          name: doc.app.name,
          owner: doc.app.owner,
          ...(doc.app.organization !== undefined ? { organization: doc.app.organization } : {}),
          installUrl: `https://github.com/apps/${encodeURIComponent(doc.app.slug)}/installations/new`,
          permissionsUrl: appPermissionsUrl(doc.app.slug, doc.app.owner, doc.app.organization ?? false),
          repositories,
        }
      : null,
    admin: doc.admin?.login ?? null,
    linear: (set("linear-api-key") || Boolean(secrets?.linearApiKey)) && team !== null,
    claude: set("claude-token") || Boolean(worker?.values.CLAUDE_CODE_OAUTH_TOKEN),
    codex: set("codex-key") || Boolean(worker?.values.CODEX_API_KEY),
    done: doc.spentAt !== undefined,
  };
}

/** POST /api/setup/github/start: the form that has GitHub make the App. */
async function startGitHub(deps: Deps, body: unknown, doc: SetupDoc): Promise<HttpResponse> {
  if (doc.app) return refuse(409, "the app is made");
  const sent = body as Record<string, unknown>;
  const address = typeof sent.address === "string" ? addressOf(sent.address) : null;
  if (address === null) return refuse(400, "not an address");
  const org = typeof sent.org === "string" && sent.org.trim() !== "" ? sent.org.trim() : null;
  if (org !== null && !ACCOUNT.test(org)) return refuse(400, "not an organization");
  // The web app's build names the API's address when the API is on another one.
  const api = typeof sent.api === "string" ? addressOf(sent.api) : null;
  if (sent.api !== undefined && sent.api !== null && api === null) return refuse(400, "bad request");
  const state = randomBytes(24).toString("base64url");
  const kept = await changeSetup(deps, (now) => {
    if (now.app) return null;
    const { api: _was, ...rest } = now;
    return { ...rest, address, ...(api !== null && api !== address ? { api } : {}), creating: { state, at: new Date(deps.now()).toISOString() } };
  });
  if (kept?.creating?.state !== state) return refuse(409, "the app is made");
  deps.recent.note(NOTE, `sent the App's manifest to GitHub, for ${org ?? "a personal account"}, calling back to ${address}`);
  return json(200, { action: manifestAction(org, state), manifest: JSON.stringify(appManifest(address, newSuffix(), api ?? address)) } satisfies SetupAppForm);
}

/** POST /api/setup/github/finish: GitHub's code, traded for the App, saved. */
async function finishGitHub(deps: Deps, body: unknown, doc: SetupDoc): Promise<HttpResponse> {
  // The page was loaded again with the same address: the App is made, and that is what it shows.
  if (doc.app) return json(200, await progressOf(deps, doc));
  const sent = body as Record<string, unknown>;
  const state = typeof sent.state === "string" ? sent.state : "";
  const code = typeof sent.githubCode === "string" ? sent.githubCode : "";
  const creating = doc.creating;
  const fresh = creating !== undefined && deps.now() - Date.parse(creating.at) <= CREATING_MS;
  if (!fresh || !safeEqual(Buffer.from(state), Buffer.from(creating!.state))) {
    deps.recent.note(NOTE, "turned away GitHub's answer: not for this setup's manifest, or over an hour old");
    return refuse(409, "not this setup");
  }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) return refuse(400, "bad request");
  let app: Awaited<ReturnType<typeof convertAppManifest>>;
  try {
    app = await convertAppManifest(code, deps.fetchGitHub);
  } catch (error) {
    deps.recent.note(NOTE, `GitHub's App could not be fetched: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "GitHub" });
  }
  if (app === null) {
    deps.recent.note(NOTE, "GitHub did not know the code for the new App: used, or over an hour old");
    return refuse(409, "github no longer has it");
  }
  const refused = await saveSetupApp(
    deps,
    { appId: String(app.id), privateKey: app.pem, clientSecret: app.clientSecret, webhookSecret: app.webhookSecret },
    SETUP_BY,
  );
  if (refused) return refused;
  deps.webMemory.clientId = app.clientId;
  const at = new Date(deps.now()).toISOString();
  const made = { id: app.id, slug: app.slug, name: app.name, owner: app.owner.login, organization: app.owner.organization, at };
  const kept = await changeSetup(deps, (now) => {
    const { creating: _done, ...rest } = now;
    return { ...rest, app: made };
  });
  deps.recent.note(NOTE, `GitHub made the App ${app.name} under ${app.owner.login}; it is saved`);
  await moveStamp(deps);
  return json(200, await progressOf(deps, kept ?? { ...doc, app: made }));
}

/** A short name for a repository, as Settings, Repositories takes it: small letters, digits and dashes. */
function shortName(name: string, taken: ReadonlySet<string>): string | null {
  let base = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 24) || "repo";
  base = base.replace(/-+$/, "");
  for (let n = 1; n < 100; n++) {
    const end = n === 1 ? "" : `-${n}`;
    const key = `${base.slice(0, 24 - end.length).replace(/-+$/, "")}${end}`;
    if (REPO_KEY.test(key) && !taken.has(key)) return key;
  }
  return null;
}

/**
 * The repositories the App is installed on, as Settings, Repositories, when none are set: each
 * plainly named, with no tests, title prefix or protected paths of its own, for an admin to say
 * more of there. Written only where nothing is yet. Never fails setup: says what it did.
 */
async function repositoriesFromApp(deps: Deps): Promise<string> {
  const store = deps.ui.store;
  const writes = deps.ui.connectors.writes;
  if (!store || !writes) return "";
  try {
    if ((await store.get("repositories")) !== null) return "";
    const seen = (await deps.ui.security.repositories()).repositories.filter((one) => !one.archived).slice(0, MAX_REPOSITORIES);
    if (seen.length === 0) return "";
    const taken = new Set<string>();
    const list: RepoTarget[] = [];
    for (const one of seen) {
      const key = shortName(one.name, taken);
      if (key === null) continue;
      taken.add(key);
      list.push({ prefix: null, owner: one.owner, name: one.name, key, kind: "other", what: `The ${one.fullName} repository`, protected: [] });
    }
    const checked = checkRepositories(list);
    if (!checked.ok) return `the App's repositories were not set: ${checked.why}`;
    const doc = { v: 1, repositories: checked.value, by: SEEDED_BY, at: new Date(deps.now()).toISOString(), seeded: true };
    if ((await writes.putJsonIf("config/repositories.json", doc, { ifNoneMatch: "*" })) === null) return "";
    setRepositories(checked.value);
    deps.webMemory.reposRead = true;
    deps.webMemory.repos = deps.now();
    return `set the repositories from the App: ${checked.value.map((one) => `${one.owner}/${one.name}`).join(", ")}`;
  } catch (error) {
    return `the App's repositories could not be set: ${safeReason(error)}`;
  }
}

/** POST /api/setup/finish: the first admin spends the code. */
async function finish(deps: Deps, request: HttpRequest, doc: SetupDoc): Promise<HttpResponse> {
  const token = bearerToken(request);
  const key = (await deps.secrets()).runTokenKey;
  const claims = token ? verifySession(token, key, Math.floor(deps.now() / 1000)) : null;
  if (!claims) return refuse(401, "sign in first");
  if (doc.admin?.id !== claims.id) return refuse(403, "not the first admin");
  const now = await progressOf(deps, doc);
  if (!now.github || !now.admin || !now.linear || !now.claude) return refuse(409, "not finished");
  // Before the code is spent: the repositories' list is what lets the organization's members in.
  const said = await repositoriesFromApp(deps);
  if (said) deps.recent.note(NOTE, said);
  const kept = await changeSetup(deps, (one) => ({ ...one, spentAt: new Date(deps.now()).toISOString() }));
  if (!kept?.spentAt) return refuse(409, "setup is done");
  deps.recent.note(NOTE, `${claims.login} finished setup: the code is spent`);
  await moveStamp(deps);
  return json(200, { ...now, done: true } satisfies SetupProgress);
}

/** The setup routes, answered before any session is asked for: the code is what lets a call in. */
export async function handleSetupRoute(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const route = `${request.method} ${request.path}`;
  if (request.rawBody.length > MAX_SETUP_BYTES) return refuse(413, "too large");
  try {
    if (route === "GET /api/setup") {
      const memory = memories.get(deps.webMemory);
      const state: SetupOpen = memory ? memory.state : (await readSetup(deps).catch(() => null))?.state ?? "unknown";
      return { ...json(200, { setup: state }), headers: { "content-type": "application/json", "cache-control": "no-store" } };
    }
    if (!["POST /api/setup/state", "POST /api/setup/github/start", "POST /api/setup/github/finish", "POST /api/setup/finish"].includes(route)) {
      return refuse(404, "not found");
    }
    let body: unknown;
    try {
      body = JSON.parse(request.rawBody.toString("utf8"));
    } catch {
      return refuse(400, "the body is not JSON");
    }
    const opened = await withCode(deps, body);
    if ("statusCode" in opened) return opened;
    switch (route) {
      case "POST /api/setup/state":
        return json(200, await progressOf(deps, opened.doc));
      case "POST /api/setup/github/start":
        return await startGitHub(deps, body, opened.doc);
      case "POST /api/setup/github/finish":
        return await finishGitHub(deps, body, opened.doc);
      default:
        return await finish(deps, request, opened.doc);
    }
  } catch (error) {
    deps.recent.note(route, `failed: ${safeReason(error)}`);
    return refuse(500, "internal error");
  }
}

// ---------------------------------------------------------------------------------------------
// GitHub's webhook.

/**
 * POST /webhooks/github: the App's webhook, on only where GitHub can reach the address. Autopilot
 * subscribes to no event, so all that comes is GitHub's ping. A delivery is taken only when signed
 * with the App's webhook secret, and nothing is done with it.
 */
export async function handleGitHubWebhook(request: HttpRequest, deps: Deps): Promise<HttpResponse> {
  const secret = (await deps.secrets()).githubWebhookSecret;
  const signature = request.headers["x-hub-signature-256"] ?? "";
  const given = /^sha256=[0-9a-f]{64}$/i.test(signature) ? Buffer.from(signature.slice(7), "hex") : null;
  if (!secret || given === null || !safeEqual(hmacSha256(secret, request.rawBody), given)) {
    deps.recent.note("GitHub webhook", secret ? "refused: the signature does not match" : "refused: no webhook secret is set");
    return refuse(401, "bad signature");
  }
  const event = (request.headers["x-github-event"] ?? "").replace(/[^a-z_]/g, "").slice(0, 40);
  deps.recent.note("GitHub webhook", `took ${event || "a delivery"}; nothing to do`);
  return { statusCode: 204, headers: {}, body: "" };
}
